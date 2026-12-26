//! One mpv instance, with a thread that draws and a thread that waits for events.

use crate::error::{err, Error, Result};
use crate::gpu::{Adapter, AdapterInfo, Gpu};
use crate::libmpv::*;
use crate::node::to_json;
use crate::share::{Share, Target};
use std::ffi::{c_void, OsString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use windows::core::Interface;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForSingleObject, INFINITE};

/// A finished picture for the page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub ring: u32,
    pub slot: u32,
    /// The texture's handle, as a value in the page's process.
    pub handle: u64,
    pub width: u32,
    pub height: u32,
    /// Counts delivered frames, from 1.
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// The answer to `command` or `set_property` with this id. `error` is mpv's text.
    Reply {
        id: u64,
        error: Option<String>,
    },
    Property {
        name: String,
        json: String,
    },
    StartFile {
        entry: i64,
    },
    FileLoaded,
    /// A seek has begun, or playback restarts for another reason.
    Seek,
    PlaybackRestart,
    /// `reason`: 0 end, 2 stopped, 3 quit, 4 error, 5 redirected.
    EndFile {
        entry: i64,
        reason: i32,
        error: Option<String>,
    },
    Log {
        level: String,
        prefix: String,
        text: String,
    },
    /// The page's process has ended. Nothing is sent until the next `attach`.
    PageLost,
    /// Nothing more is drawn until `rebuild`.
    RenderFailed {
        message: String,
    },
    /// mpv dropped events because they weren't read in time.
    Overflow,
    Shutdown,
}

/// Where frames and events go. Called from the player's own threads.
pub trait Sink: Send + Sync + 'static {
    fn frame(&self, frame: Frame);
    fn event(&self, event: Event);
}

pub struct Config {
    pub library: OsString,
    /// Set in this order, before mpv starts. A name that begins with `?` may be
    /// unknown: a build without scripts has no option to switch them off.
    pub options: Vec<(String, String)>,
    pub adapter: Adapter,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stats {
    pub delivered: u64,
    /// Frames mpv had ready while the page was hidden, gone or holding every texture.
    pub skipped: u64,
    /// Handles open in the page's process.
    pub remote_handles: usize,
}

struct State {
    share: Share,
    size: (u32, u32),
    visible: bool,
    /// Draw again even if mpv has no new frame.
    redraw: bool,
    /// The page shows an older picture than mpv's current one.
    stale: bool,
    stop: bool,
    rebuild: Option<(Adapter, SyncSender<Result<AdapterInfo>>)>,
    /// The render thread has ended, so nothing will answer `rebuild`.
    render_ended: bool,
}

/// An auto-reset event that wakes the render thread.
struct Wake(HANDLE);
// SAFETY: an event handle may be used from any thread.
unsafe impl Send for Wake {}
// SAFETY: as above.
unsafe impl Sync for Wake {}

impl Wake {
    fn set(&self) {
        // SAFETY: the handle is open for as long as `self`.
        let _ = unsafe { SetEvent(self.0) };
    }
}

impl Drop for Wake {
    fn drop(&mut self) {
        // SAFETY: created in `Player::new` and closed only here.
        let _ = unsafe { CloseHandle(self.0) };
    }
}

struct Inner {
    lib: Lib,
    mpv: *mut Handle,
    sink: Box<dyn Sink>,
    state: Mutex<State>,
    wake: Wake,
    stopping: AtomicBool,
    delivered: AtomicU64,
    skipped: AtomicU64,
}
// SAFETY: mpv's client API may be called from any thread. The render context is
// not here: the render thread owns it.
unsafe impl Send for Inner {}
// SAFETY: as above.
unsafe impl Sync for Inner {}

impl Inner {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Runs `change` and wakes the render thread to act on it.
    fn update<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        let result = change(&mut self.state());
        self.wake.set();
        result
    }
}

pub struct Player {
    inner: Arc<Inner>,
    render: Option<JoinHandle<()>>,
    events: Option<JoinHandle<()>>,
    adapter: Mutex<AdapterInfo>,
    /// Outlives a `rebuild` that fails, so that the next one can put it back.
    video_off: Mutex<Option<VideoOff>>,
}

/// What `rebuild` has switched off.
struct VideoOff {
    track: String,
    /// It was playing, and without sound there was nothing to go on with.
    resume: bool,
}

impl Player {
    pub fn new(config: Config, sink: Box<dyn Sink>) -> Result<Player> {
        let lib = Lib::load(&config.library)?;
        // SAFETY: a plain call.
        let wake = Wake(
            unsafe { CreateEventW(None, false, false, None) }.map_err(|e| Error(e.to_string()))?,
        );
        let mpv = start_mpv(&lib, &config.options)?;
        let inner = Arc::new(Inner {
            lib,
            mpv,
            sink,
            state: Mutex::new(State {
                share: Share::default(),
                size: (config.width.max(1), config.height.max(1)),
                visible: true,
                redraw: false,
                stale: false,
                stop: false,
                rebuild: None,
                render_ended: false,
            }),
            wake,
            stopping: AtomicBool::new(false),
            delivered: AtomicU64::new(0),
            skipped: AtomicU64::new(0),
        });
        // From here on, dropping the player stops the threads and mpv.
        let mut player = Player {
            inner: inner.clone(),
            render: None,
            events: None,
            adapter: Mutex::new(AdapterInfo {
                name: String::new(),
                luid: String::new(),
                software: false,
            }),
            video_off: Mutex::new(None),
        };
        let (ready, started) = sync_channel(1);
        let shared = inner.clone();
        player.render = Some(spawn("mpv-render", inner.clone(), move || {
            // Also when it panics: `rebuild` must not wait for a thread that is gone.
            let _ended = RenderEnded(&shared);
            render_thread(&shared, config.adapter, ready)
        })?);
        let info = started
            .recv()
            .map_err(|_| Error("the render thread stopped".into()))??;
        *player.adapter.lock().unwrap_or_else(|e| e.into_inner()) = info;
        let shared = inner.clone();
        player.events = Some(spawn("mpv-events", inner, move || event_thread(&shared))?);
        Ok(player)
    }

    pub fn adapter(&self) -> AdapterInfo {
        self.adapter
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Sends frames to the process `pid` from now on. Ends any earlier page. The new
    /// one counts as visible: a page that reloads says it is hidden on its way out.
    pub fn attach(&self, pid: u32) -> Result<()> {
        self.inner.update(|s| {
            s.redraw = true;
            s.visible = true;
            s.share.attach(pid)
        })
    }

    /// The page reloaded, crashed or closed its port.
    pub fn detach(&self) {
        self.inner.update(|s| s.share.detach());
    }

    pub fn release(&self, ring: u32, slot: u32) {
        self.inner.update(|s| {
            s.share.release(ring, slot);
            s.redraw |= s.stale;
        });
    }

    pub fn ring_passed(&self, ring: u32) {
        self.inner.update(|s| {
            s.share.passed(ring);
            // A size change that had to wait for the page.
            s.redraw |= s.share.size().is_some_and(|size| size != s.size);
        });
    }

    pub fn resize(&self, width: u32, height: u32) {
        let size = (width.max(1), height.max(1));
        self.inner.update(|s| {
            s.redraw |= s.size != size;
            s.size = size;
        });
    }

    /// A hidden page gets no frames. mpv keeps its timing and the sound goes on.
    pub fn set_visible(&self, visible: bool) {
        self.inner.update(|s| {
            s.redraw |= visible && !s.visible;
            s.visible = visible;
        });
    }

    /// Moves to a new graphics device, after `RenderFailed` or when Chromium's GPU
    /// process has restarted. Playback continues where it is.
    pub fn rebuild(&self, adapter: Adapter) -> Result<AdapterInfo> {
        // The video track is switched off first. When a render context is freed under
        // a playing track, mpv ends a file that has no sound. For a moment such
        // a file then has no track at all. mpv takes that for the end too and pauses,
        // so whether it was playing is put back.
        let mut held = self.video_off.lock().unwrap_or_else(|e| e.into_inner());
        let playing = self.get_property("pause")? == "false";
        if playing {
            self.set_now("pause", "yes")?;
        }
        if let Some(track) = self.selected("vid")? {
            self.set_now("vid", "no")?;
            *held = Some(VideoOff {
                track,
                resume: false,
            });
        }
        let (done, result) = sync_channel(1);
        let asked = self.inner.update(|s| {
            let alive = !s.render_ended;
            if alive {
                s.rebuild = Some((adapter, done));
            }
            alive
        });
        let made = match asked.then(|| result.recv()) {
            Some(Ok(made)) => made,
            _ => err("the render thread stopped"),
        };
        let mut resume = playing;
        if let Some(off) = held.as_mut() {
            resume |= off.resume;
            if made.is_ok() {
                self.set_now("vid", &off.track)?;
            } else if resume && self.selected("aid")?.is_none() {
                // Nothing is left to play, and mpv would end the file.
                off.resume = true;
                resume = false;
            }
        }
        if made.is_ok() {
            *held = None;
        }
        if resume {
            self.set_now("pause", "no")?;
        }
        let info = made?;
        *self.adapter.lock().unwrap_or_else(|e| e.into_inner()) = info.clone();
        Ok(info)
    }

    /// The track that `vid` or `aid` has chosen, or `None` when it is off.
    fn selected(&self, name: &str) -> Result<Option<String>> {
        let track = self.get_property(name)?;
        let track = track.trim_matches('"');
        Ok((!matches!(track, "no" | "false")).then(|| track.to_string()))
    }

    /// Sets a property and returns once mpv has acted on it.
    fn set_now(&self, name: &str, value: &str) -> Result<()> {
        let (key, value) = (cstring(name)?, cstring(value)?);
        let mut value = value.as_ptr();
        // SAFETY: FORMAT_STRING takes a `char **`, copied during the call.
        let code = unsafe {
            (self.inner.lib.set_property)(
                self.inner.mpv,
                key.as_ptr(),
                FORMAT_STRING,
                (&raw mut value).cast(),
            )
        };
        self.inner.lib.check(code, name)
    }

    /// Runs an mpv command. `Event::Reply` with `id` follows, unless `id` is 0.
    pub fn command(&self, args: &[String], id: u64) -> Result<()> {
        let args = args
            .iter()
            .map(|a| cstring(a))
            .collect::<Result<Vec<_>>>()?;
        let mut raw: Vec<_> = args
            .iter()
            .map(|a| a.as_ptr())
            .chain([std::ptr::null()])
            .collect();
        // SAFETY: a NULL-terminated array of strings that mpv copies during the call.
        let code = unsafe { (self.inner.lib.command_async)(self.inner.mpv, id, raw.as_mut_ptr()) };
        self.inner.lib.check(code, "command")
    }

    pub fn set_property(&self, name: &str, value: &str, id: u64) -> Result<()> {
        let (key, value) = (cstring(name)?, cstring(value)?);
        let mut value = value.as_ptr();
        // SAFETY: FORMAT_STRING takes a `char **`, copied during the call.
        let code = unsafe {
            (self.inner.lib.set_property_async)(
                self.inner.mpv,
                id,
                key.as_ptr(),
                FORMAT_STRING,
                (&raw mut value).cast(),
            )
        };
        self.inner.lib.check(code, name)
    }

    /// The value as JSON.
    pub fn get_property(&self, name: &str) -> Result<String> {
        property(&self.inner.lib, self.inner.mpv, name)
    }

    /// `Event::Property` follows now and on every change.
    pub fn observe(&self, name: &str) -> Result<()> {
        let key = cstring(name)?;
        // SAFETY: mpv copies the name during the call.
        let code = unsafe {
            (self.inner.lib.observe_property)(self.inner.mpv, 0, key.as_ptr(), FORMAT_NODE)
        };
        self.inner.lib.check(code, name)
    }

    pub fn stats(&self) -> Stats {
        Stats {
            delivered: self.inner.delivered.load(Ordering::Relaxed),
            skipped: self.inner.skipped.load(Ordering::Relaxed),
            remote_handles: self.inner.state().share.remote_handles(),
        }
    }
}

/// Marks the end of the render thread, however it ends.
struct RenderEnded<'a>(&'a Inner);

impl Drop for RenderEnded<'_> {
    fn drop(&mut self) {
        let mut s = self.0.state();
        s.render_ended = true;
        // Dropping the sender wakes a `rebuild` that is waiting.
        s.rebuild = None;
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        let inner = &self.inner;
        inner.stopping.store(true, Ordering::SeqCst);
        inner.update(|s| {
            s.stop = true;
            s.share.detach();
        });
        // The render context has to go before mpv itself.
        self.render.take().map(JoinHandle::join);
        // SAFETY: mpv is alive until `terminate_destroy` below, after both threads.
        unsafe { (inner.lib.wakeup)(inner.mpv) };
        self.events.take().map(JoinHandle::join);
        // SAFETY: nothing uses the handle any more, and this runs once.
        unsafe { (inner.lib.terminate_destroy)(inner.mpv) };
    }
}

fn spawn(
    name: &str,
    inner: Arc<Inner>,
    body: impl FnOnce() + Send + 'static,
) -> Result<JoinHandle<()>> {
    std::thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            if let Err(panic) = catch_unwind(AssertUnwindSafe(body)) {
                let text = panic
                    .downcast_ref::<String>()
                    .map(String::as_str)
                    .or(panic.downcast_ref::<&str>().copied());
                inner.sink.event(Event::RenderFailed {
                    message: format!("internal error: {}", text.unwrap_or("unknown")),
                });
            }
        })
        .map_err(|e| Error(format!("starting a thread: {e}")))
}

fn start_mpv(lib: &Lib, options: &[(String, String)]) -> Result<*mut Handle> {
    // SAFETY: the handle is used only while it is alive, and freed on every error path.
    unsafe {
        let mpv = (lib.create)();
        if mpv.is_null() {
            return err("mpv could not be created");
        }
        let started = (|| {
            for (name, value) in options {
                let (name, optional) = match name.strip_prefix('?') {
                    Some(name) => (name, true),
                    None => (name.as_str(), false),
                };
                let (key, text) = (cstring(name)?, cstring(value)?);
                let code = (lib.set_option_string)(mpv, key.as_ptr(), text.as_ptr());
                if !(optional && code == ERROR_OPTION_NOT_FOUND) {
                    lib.check(code, name)?;
                }
            }
            lib.check(
                (lib.request_log_messages)(mpv, c"warn".as_ptr()),
                "request_log_messages",
            )?;
            lib.check((lib.initialize)(mpv), "mpv could not start")
        })();
        if let Err(e) = started {
            (lib.terminate_destroy)(mpv);
            return Err(e);
        }
        Ok(mpv)
    }
}

pub(crate) fn property(lib: &Lib, mpv: *mut Handle, name: &str) -> Result<String> {
    let key = cstring(name)?;
    let mut node = RawNode {
        u: RawNodeValue { int64: 0 },
        format: FORMAT_NONE,
    };
    // SAFETY: mpv fills the node on success, and it is freed after being read.
    unsafe {
        lib.check(
            (lib.get_property)(mpv, key.as_ptr(), FORMAT_NODE, (&raw mut node).cast()),
            name,
        )?;
        let mut json = String::new();
        to_json(&node, &mut json);
        (lib.free_node_contents)(&mut node);
        Ok(json)
    }
}

/// The versions behind a library file, without a window, sound or a graphics device.
pub fn versions(library: &OsString) -> Result<Vec<(String, String)>> {
    let lib = Lib::load(library)?;
    let options = [
        ("config", "no"),
        ("vo", "null"),
        ("ao", "null"),
        ("?load-scripts", "no"),
        ("?ytdl", "no"),
        ("terminal", "no"),
    ];
    let mpv = start_mpv(&lib, &options.map(|(k, v)| (k.to_string(), v.to_string())))?;
    let found = ["mpv-version", "ffmpeg-version", "mpv-configuration"]
        .into_iter()
        .map(|name| Ok((name.to_string(), property(&lib, mpv, name)?)))
        .collect();
    // SAFETY: created above and not used again.
    unsafe { (lib.terminate_destroy)(mpv) };
    found
}

/// Called by mpv from any thread. It may only signal.
unsafe extern "C" fn on_update(wake: *mut c_void) {
    let _ = catch_unwind(|| {
        // SAFETY: points at the `Wake` inside `Inner`, which outlives the render context.
        unsafe { &*wake.cast::<Wake>() }.set();
    });
}

/// mpv's render context together with the device it draws on.
struct Renderer {
    lib: Lib,
    context: *mut RenderContext,
    gpu: Gpu,
    /// Whether mpv has given a frame yet. Before that, drawing would give black.
    has_picture: bool,
}

impl Renderer {
    fn new(inner: &Inner, adapter: Adapter) -> Result<Renderer> {
        let gpu = Gpu::new(adapter)?;
        let mut init = D3d11InitParams {
            device: gpu.device.as_raw(),
        };
        let mut params = [
            RenderParam {
                kind: RENDER_PARAM_API_TYPE,
                data: c"d3d11".as_ptr().cast_mut().cast(),
            },
            RenderParam {
                kind: RENDER_PARAM_D3D11_INIT_PARAMS,
                data: (&raw mut init).cast(),
            },
            RenderParam {
                kind: RENDER_PARAM_INVALID,
                data: std::ptr::null_mut(),
            },
        ];
        let mut context = std::ptr::null_mut();
        // SAFETY: the parameters live through the call, and mpv takes its own
        // reference to the device. The callback's pointer is valid until `drop` frees
        // the context, because the render thread holds `inner`.
        unsafe {
            inner.lib.check(
                (inner.lib.render_context_create)(&mut context, inner.mpv, params.as_mut_ptr()),
                "mpv can't draw on this graphics device",
            )?;
            (inner.lib.render_context_set_update_callback)(
                context,
                Some(on_update),
                (&raw const inner.wake).cast_mut().cast(),
            );
        }
        Ok(Renderer {
            lib: inner.lib,
            context,
            gpu,
            has_picture: false,
        })
    }

    fn has_frame(&self) -> bool {
        // SAFETY: the context is alive, and only this thread uses it.
        let update = unsafe { (self.lib.render_context_update)(self.context) };
        update & RENDER_UPDATE_FRAME != 0
    }

    /// Draws mpv's current frame and waits until the graphics card is done with it.
    fn draw(&mut self, target: &Target) -> Result<()> {
        let mut fbo = D3d11Fbo {
            tex: target.texture.as_raw(),
        };
        self.render(RENDER_PARAM_D3D11_FBO, (&raw mut fbo).cast())?;
        self.gpu.finish()
    }

    /// Takes mpv's frame without drawing it, which keeps mpv's timing right.
    fn skip(&mut self) -> Result<()> {
        let mut yes = 1i32;
        self.render(RENDER_PARAM_SKIP_RENDERING, (&raw mut yes).cast())?;
        self.gpu.lost()
    }

    fn render(&mut self, kind: i32, data: *mut c_void) -> Result<()> {
        let mut params = [
            RenderParam { kind, data },
            RenderParam {
                kind: RENDER_PARAM_INVALID,
                data: std::ptr::null_mut(),
            },
        ];
        // SAFETY: the parameters live through the call, and only this thread uses the context.
        let code = unsafe { (self.lib.render_context_render)(self.context, params.as_mut_ptr()) };
        self.lib.check(code, "drawing a frame")?;
        // SAFETY: as above.
        unsafe { (self.lib.render_context_report_swap)(self.context) };
        Ok(())
    }
}

impl Drop for Renderer {
    fn drop(&mut self) {
        // SAFETY: created in `new`, freed once, on the thread that used it.
        unsafe { (self.lib.render_context_free)(self.context) };
    }
}

fn render_thread(inner: &Inner, adapter: Adapter, ready: SyncSender<Result<AdapterInfo>>) {
    let mut renderer = match Renderer::new(inner, adapter) {
        Ok(r) => {
            let _ = ready.send(Ok(r.gpu.info.clone()));
            Some(r)
        }
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    // A failed renderer is kept until the next one: freeing it would make mpv drop
    // the video track.
    let mut failed = false;
    loop {
        // SAFETY: the event lives as long as `inner`.
        unsafe { WaitForSingleObject(inner.wake.0, INFINITE) };
        let rebuild = {
            let mut s = inner.state();
            if s.stop {
                return;
            }
            s.rebuild.take()
        };
        if let Some((adapter, done)) = rebuild {
            // The old context first: mpv allows one at a time.
            renderer = None;
            failed = false;
            let made = Renderer::new(inner, adapter);
            inner.state().share.retire();
            let _ = done.send(made.map(|r| {
                let info = r.gpu.info.clone();
                renderer = Some(r);
                info
            }));
        }
        if let Some(r) = renderer.as_mut().filter(|_| !failed) {
            if let Err(e) = step(inner, r) {
                failed = true;
                inner.sink.event(Event::RenderFailed { message: e.0 });
            }
        }
    }
}

/// Draws, skips, or does nothing. Whatever has to happen again later sets the wake event.
fn step(inner: &Inner, renderer: &mut Renderer) -> Result<()> {
    let fresh = renderer.has_frame();
    renderer.has_picture |= fresh;
    let target = {
        let mut s = inner.state();
        if !fresh && !std::mem::take(&mut s.redraw) {
            return Ok(());
        }
        s.redraw = false;
        if !renderer.has_picture {
            return Ok(());
        }
        let size = s.size;
        let had_page = s.share.has_page();
        let target = if s.visible {
            s.share.acquire(&renderer.gpu.device, size)?
        } else {
            None
        };
        s.stale = target.is_none();
        if had_page && !s.share.has_page() {
            inner.sink.event(Event::PageLost);
        }
        target
    };
    let Some(target) = target else {
        if fresh {
            inner.skipped.fetch_add(1, Ordering::Relaxed);
            renderer.skip()?;
        }
        return Ok(());
    };
    renderer.draw(&target)?;
    // Under the lock, so that `detach` can't close the handle before the frame is out.
    let s = inner.state();
    if s.share.deliverable(&target) {
        let seq = inner.delivered.fetch_add(1, Ordering::Relaxed) + 1;
        let (width, height) = target.size;
        inner.sink.frame(Frame {
            ring: target.ring,
            slot: target.slot,
            handle: target.handle,
            width,
            height,
            seq,
        });
    }
    Ok(())
}

fn event_thread(inner: &Inner) {
    while !inner.stopping.load(Ordering::SeqCst) {
        // SAFETY: only this thread waits for events, and each one is read before the next wait.
        let event = unsafe {
            let raw = &*(inner.lib.wait_event)(inner.mpv, -1.0);
            convert(&inner.lib, raw)
        };
        if let Some(event) = event {
            let last = event == Event::Shutdown;
            inner.sink.event(event);
            if last {
                return;
            }
        }
    }
}

/// # Safety
/// `raw` came from `mpv_wait_event`, and no later wait has happened.
unsafe fn convert(lib: &Lib, raw: &RawEvent) -> Option<Event> {
    let error = |code| lib.check(code, "mpv").err().map(|e| e.0);
    // SAFETY: `event_id` says what `data` points at.
    unsafe {
        Some(match raw.event_id {
            EVENT_COMMAND_REPLY | EVENT_SET_PROPERTY_REPLY if raw.reply_userdata != 0 => {
                Event::Reply {
                    id: raw.reply_userdata,
                    error: error(raw.error),
                }
            }
            EVENT_PROPERTY_CHANGE => {
                let p = &*raw.data.cast::<RawProperty>();
                let mut json = String::from("null");
                if p.format == FORMAT_NODE && !p.data.is_null() {
                    json.clear();
                    to_json(&*p.data.cast::<RawNode>(), &mut json);
                }
                Event::Property {
                    name: text(p.name)?,
                    json,
                }
            }
            EVENT_START_FILE => Event::StartFile {
                entry: (*raw.data.cast::<RawStartFile>()).playlist_entry_id,
            },
            EVENT_FILE_LOADED => Event::FileLoaded,
            EVENT_SEEK => Event::Seek,
            EVENT_PLAYBACK_RESTART => Event::PlaybackRestart,
            EVENT_END_FILE => {
                let e = &*raw.data.cast::<RawEndFile>();
                Event::EndFile {
                    entry: e.playlist_entry_id,
                    reason: e.reason,
                    error: error(e.error),
                }
            }
            EVENT_LOG_MESSAGE => {
                let l = &*raw.data.cast::<RawLog>();
                Event::Log {
                    level: text(l.level)?,
                    prefix: text(l.prefix)?,
                    text: text(l.text)?.trim_end().to_string(),
                }
            }
            EVENT_QUEUE_OVERFLOW => Event::Overflow,
            EVENT_SHUTDOWN => Event::Shutdown,
            _ => return None,
        })
    }
}
