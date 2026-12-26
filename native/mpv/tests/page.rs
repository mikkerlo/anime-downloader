//! The rules for handles in the page's process (#824), against a real second
//! process. Needs `LIBMPV_PATH`; `MPV_TEST_ADAPTER=software` runs them without a
//! graphics card.
#![cfg(windows)]

use anime_dl_mpv::gpu::{Adapter, Gpu};
use anime_dl_mpv::player::{versions, Config, Event, Frame, Player, Sink};
use anime_dl_mpv::selftest::{self, count_colors};
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessHandleCount};

fn library() -> OsString {
    std::env::var_os("LIBMPV_PATH").expect("LIBMPV_PATH names libmpv-2.dll")
}

fn adapter() -> Adapter {
    match std::env::var("MPV_TEST_ADAPTER").as_deref() {
        Ok("software") => Adapter::Software,
        _ => Adapter::Default,
    }
}

// ---- The second process: this test program again, running `page_process`.

struct Page {
    child: Child,
    to: ChildStdin,
    from: BufReader<ChildStdout>,
}

impl Page {
    fn start() -> Page {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "page_process", "--nocapture"])
            .env("MPV_TEST_PAGE", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let (to, from) = (
            child.stdin.take().unwrap(),
            BufReader::new(child.stdout.take().unwrap()),
        );
        let mut page = Page { child, to, from };
        assert_eq!(page.ask("ready"), "yes");
        page
    }

    fn ask(&mut self, question: &str) -> String {
        writeln!(self.to, "{question}").unwrap();
        for line in (&mut self.from).lines() {
            // The test runner prints its own text, sometimes on the same line.
            if let Some((_, answer)) = line.unwrap().split_once("@@") {
                return answer.to_string();
            }
        }
        panic!("the page process has ended");
    }

    fn handles(&mut self) -> i64 {
        self.ask("handles").parse().unwrap()
    }

    /// Opens a frame as the page does. `Ok` holds the number of colours in it.
    fn import(&mut self, f: &Frame) -> Result<u32, String> {
        let answer = self.ask(&format!("import {} {} {}", f.handle, f.width, f.height));
        answer.parse().map_err(|_| answer)
    }
}

impl Drop for Page {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn own_handles() -> u32 {
    let mut count = 0;
    // SAFETY: a plain query of this process.
    unsafe { GetProcessHandleCount(GetCurrentProcess(), &mut count) }.unwrap();
    count
}

#[test]
#[ignore = "started by the other tests as a second process"]
fn page_process() {
    if std::env::var_os("MPV_TEST_PAGE").is_none() {
        return;
    }
    let gpu = Gpu::new(adapter()).unwrap();
    for line in std::io::stdin().lock().lines() {
        let line = line.unwrap();
        let words: Vec<_> = line.split(' ').collect();
        let answer = match words[0] {
            // The graphics driver opens handles of its own for a moment.
            "ready" => {
                let (mut last, mut since) = (own_handles(), Instant::now());
                while since.elapsed() < Duration::from_millis(400) {
                    std::thread::sleep(Duration::from_millis(20));
                    let now = own_handles();
                    if now != last {
                        (last, since) = (now, Instant::now());
                    }
                }
                "yes".to_string()
            }
            "handles" => own_handles().to_string(),
            _ => {
                let n = |i: usize| words[i].parse::<u64>().unwrap();
                let frame = Frame {
                    ring: 0,
                    slot: 0,
                    seq: 0,
                    handle: n(1),
                    width: n(2) as u32,
                    height: n(3) as u32,
                };
                count_colors(&gpu, &frame)
                    .map_or_else(|e| e.0.replace('\n', " "), |c| c.to_string())
            }
        };
        println!("@@{answer}");
    }
}

// ---- A player that plays a generated picture.

struct Out(Mutex<Sender<Frame>>, Mutex<Sender<Event>>, Arc<AtomicBool>);
impl Sink for Out {
    fn frame(&self, frame: Frame) {
        assert!(
            !self.2.load(Ordering::SeqCst),
            "a test breaks the render thread"
        );
        let _ = self.0.lock().unwrap().send(frame);
    }
    fn event(&self, event: Event) {
        let _ = self.1.lock().unwrap().send(event);
    }
}

struct Rig {
    player: Player,
    frames: Receiver<Frame>,
    events: Receiver<Event>,
    /// The next frame panics on the render thread.
    broken: Arc<AtomicBool>,
}

const LONG: Duration = Duration::from_secs(15);

impl Rig {
    fn new() -> Rig {
        let options = [
            ("config", "no"),
            ("vo", "libmpv"),
            ("ao", "null"),
            ("?load-scripts", "no"),
            ("?ytdl", "no"),
            ("terminal", "no"),
            ("hwdec", "no"),
        ];
        let ((f, frames), (e, events)) = (channel(), channel());
        let broken = Arc::new(AtomicBool::new(false));
        let config = Config {
            library: library(),
            options: options.map(|(k, v)| (k.into(), v.into())).into(),
            adapter: adapter(),
            width: 320,
            height: 180,
        };
        let player = Player::new(
            config,
            Box::new(Out(Mutex::new(f), Mutex::new(e), broken.clone())),
        )
        .unwrap();
        let source = "av://lavfi:testsrc2=size=320x180:rate=30:duration=600";
        player
            .command(&["loadfile".into(), source.into()], 0)
            .unwrap();
        Rig {
            player,
            frames,
            events,
            broken,
        }
    }

    fn frame(&self) -> Frame {
        self.frames.recv_timeout(LONG).expect("a frame")
    }

    /// Everything that has arrived is taken out, so the next frame is a new one.
    fn drain(&self) -> Vec<Frame> {
        self.frames.try_iter().collect()
    }

    /// Behaves like a page that keeps up, until a frame has this size.
    fn follow(&self, width: u32, height: u32) -> Frame {
        let f = self.follow_and_hold(width, height);
        self.player.release(f.ring, f.slot);
        f
    }

    /// The same, but the last frame isn't given back yet. Only then can it be read:
    /// mpv draws into a released texture again.
    fn follow_and_hold(&self, width: u32, height: u32) -> Frame {
        let start = Instant::now();
        loop {
            let f = self.frame();
            self.player.ring_passed(f.ring);
            if (f.width, f.height) == (width, height) {
                return f;
            }
            self.player.release(f.ring, f.slot);
            assert!(
                start.elapsed() < LONG,
                "no {width}x{height} frame, still {}x{}",
                f.width,
                f.height
            );
        }
    }

    fn time(&self) -> f64 {
        self.player
            .get_property("time-pos")
            .ok()
            .and_then(|t| t.parse().ok())
            .unwrap_or(0.0)
    }

    fn event(&self, wanted: impl Fn(&Event) -> bool) -> Event {
        let start = Instant::now();
        loop {
            let e = self.events.recv_timeout(LONG).expect("an event");
            if wanted(&e) {
                return e;
            }
            assert!(start.elapsed() < LONG);
        }
    }
}

// ---- The tests.

/// Windows and the graphics driver open one or two handles in the page process now
/// and then. Every test that uses this would leave at least four behind.
fn assert_no_leak(before: i64, after: i64) {
    assert!(after - before < 4, "{before} handles before, {after} after");
}

#[test]
fn many_sizes_leave_no_handle_behind() {
    let (rig, mut page) = (Rig::new(), Page::start());
    let before = page.handles();
    rig.player.attach(page.child.id()).unwrap();
    for i in 0..60 {
        let (w, h) = (200 + i * 7, 120 + (i * 31) % 200);
        rig.player.resize(w, h);
        rig.follow(w, h);
        // At most the current ring and one that the page hasn't passed yet.
        assert!(
            rig.player.stats().remote_handles <= 12,
            "{:?}",
            rig.player.stats()
        );
    }
    rig.player.detach();
    assert_eq!(rig.player.stats().remote_handles, 0);
    assert_no_leak(before, page.handles());
}

#[test]
fn a_page_that_goes_away_leaves_no_handle_behind() {
    let (rig, mut page) = (Rig::new(), Page::start());
    let before = page.handles();
    // Three pages in the same process, as after reloads. None confirms anything.
    for round in 0..3 {
        rig.player.attach(page.child.id()).unwrap();
        for i in 0..4 {
            rig.player.resize(300 + i * 10 + round, 200);
            rig.frame();
        }
        assert!(page.handles() > before);
        rig.player.detach();
        assert_no_leak(before, page.handles());
        rig.drain();
    }
}

#[test]
fn an_old_handle_stays_open_until_the_page_is_past_it() {
    let (rig, mut page) = (Rig::new(), Page::start());
    rig.player.attach(page.child.id()).unwrap();
    let old = rig.frame();
    rig.player.resize(400, 226);
    // Neither frame is released: mpv would draw into it again while it is read.
    let new = loop {
        let f = rig.frame();
        if f.ring != old.ring {
            break f;
        }
        rig.player.release(f.ring, f.slot);
    };
    // The page is still working through its queue: the old frame has its old size.
    assert!(page.import(&old).unwrap() > 8);
    assert!(page.import(&new).unwrap() > 8);
    // More frames of the old ring can follow this one.
    rig.player.ring_passed(old.ring);
    assert!(page.import(&old).unwrap() > 8);
    rig.player.ring_passed(new.ring);
    page.import(&old)
        .expect_err("closed once the page is past the ring");
    assert!(page.import(&new).unwrap() > 8);
}

#[test]
fn a_silent_page_cannot_fill_the_memory() {
    let (rig, page) = (Rig::new(), Page::start());
    rig.player.attach(page.child.id()).unwrap();
    // Dragging a window edge while the page answers nothing.
    for i in 0..50 {
        rig.player.resize(300 + i, 200);
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        rig.player.stats().remote_handles <= 18,
        "{:?}",
        rig.player.stats()
    );
    // Once it answers, the last size arrives.
    for f in rig.drain() {
        rig.player.ring_passed(f.ring);
        rig.player.release(f.ring, f.slot);
    }
    rig.follow(349, 200);
}

#[test]
fn without_a_free_texture_frames_are_skipped_and_mpv_goes_on() {
    let (rig, page) = (Rig::new(), Page::start());
    rig.player.attach(page.child.id()).unwrap();
    let held: Vec<_> = (0..6).map(|_| rig.frame()).collect();
    let mut slots: Vec<_> = held.iter().map(|f| f.slot).collect();
    slots.sort();
    assert_eq!(
        slots,
        [0, 1, 2, 3, 4, 5],
        "a texture was reused while the page held it"
    );
    let (time, skipped) = (rig.time(), rig.player.stats().skipped);
    assert_eq!(
        rig.frames.recv_timeout(Duration::from_millis(1000)),
        Err(RecvTimeoutError::Timeout)
    );
    assert!(rig.time() - time > 0.7, "mpv stood still");
    assert!(rig.player.stats().skipped - skipped > 15);
    // Even while paused, a released texture brings the picture up to date.
    rig.player.set_property("pause", "yes", 7).unwrap();
    rig.event(|e| *e == Event::Reply { id: 7, error: None });
    rig.player.release(held[3].ring, held[3].slot);
    assert_eq!(rig.frame().slot, 3);
}

#[test]
fn a_hidden_page_gets_nothing_and_the_picture_comes_back() {
    let (rig, page) = (Rig::new(), Page::start());
    rig.player.attach(page.child.id()).unwrap();
    rig.follow(320, 180);
    rig.player.set_visible(false);
    std::thread::sleep(Duration::from_millis(100));
    for f in rig.drain() {
        rig.player.release(f.ring, f.slot);
    }
    let time = rig.time();
    assert_eq!(
        rig.frames.recv_timeout(Duration::from_millis(1000)),
        Err(RecvTimeoutError::Timeout)
    );
    assert!(rig.time() - time > 0.7, "mpv stood still");
    let start = Instant::now();
    rig.player.set_visible(true);
    rig.frame();
    assert!(start.elapsed() < Duration::from_millis(500));
    // A page that reloads says it is hidden, and the next one doesn't inherit that.
    rig.player.set_visible(false);
    rig.player.attach(page.child.id()).unwrap();
    rig.drain();
    rig.follow(320, 180);
}

#[test]
fn a_dead_page_process_is_harmless() {
    let rig = Rig::new();
    let mut page = Page::start();
    let pid = page.child.id();
    rig.player.attach(pid).unwrap();
    rig.follow(320, 180);
    page.child.kill().unwrap();
    page.child.wait().unwrap();
    rig.player.resize(500, 300);
    rig.event(|e| *e == Event::PageLost);
    assert!(rig.player.attach(pid).is_err());
    // The next page simply goes on.
    let mut next = Page::start();
    rig.player.attach(next.child.id()).unwrap();
    rig.drain();
    let f = rig.follow_and_hold(500, 300);
    assert!(next.import(&f).unwrap() > 8);
}

#[test]
fn a_new_graphics_device_continues_where_playback_is() {
    let (rig, mut page) = (Rig::new(), Page::start());
    rig.player.attach(page.child.id()).unwrap();
    while rig.time() < 1.0 {
        rig.follow(320, 180);
    }
    let before = rig.drain().last().map_or(0, |f| f.ring);
    rig.player.rebuild(adapter()).unwrap();
    let (mut read, start) = (0, Instant::now());
    while read < 5 {
        let f = rig.follow_and_hold(320, 180);
        if f.ring > before.max(1) {
            assert!(page.import(&f).unwrap() > 8, "picture {read} is empty");
            read += 1;
        }
        rig.player.release(f.ring, f.slot);
        assert!(start.elapsed() < LONG, "no frame of the new device");
    }
    assert!(rig.time() >= 1.0, "playback started again");
    std::thread::sleep(Duration::from_millis(300));
    rig.follow(320, 180);
}

const NO_ADAPTER: Adapter = Adapter::Ids {
    vendor: 1,
    device: 2,
    sub_sys: 3,
    revision: 4,
};

#[test]
fn the_picture_comes_back_after_a_failed_graphics_device() {
    let (rig, page) = (Rig::new(), Page::start());
    rig.player.attach(page.child.id()).unwrap();
    rig.follow(320, 180);
    for _ in 0..2 {
        rig.player.rebuild(NO_ADAPTER).unwrap_err();
    }
    // Long enough for mpv to end a file that it thinks has nothing left to play.
    std::thread::sleep(Duration::from_millis(500));
    rig.drain();
    let time = rig.time();
    rig.player.rebuild(adapter()).unwrap();
    // The new device can hand over the picture it stopped at before going on.
    let start = Instant::now();
    while rig.time() < time + 0.5 {
        rig.follow(320, 180);
        assert!(start.elapsed() < LONG, "it stands still");
    }
}

#[test]
fn rebuild_is_an_error_once_the_render_thread_has_ended() {
    let (rig, page) = (Rig::new(), Page::start());
    rig.player.attach(page.child.id()).unwrap();
    rig.follow(320, 180);
    rig.broken.store(true, Ordering::SeqCst);
    rig.player.resize(400, 226);
    rig.event(|e| matches!(e, Event::RenderFailed { .. }));
    let (done, result) = channel();
    std::thread::spawn(move || {
        let answer = rig.player.rebuild(adapter()).map_err(|e| e.0);
        // Closing works too.
        drop(rig);
        let _ = done.send(answer);
    });
    let answer = result.recv_timeout(LONG).expect("rebuild waits forever");
    assert!(answer.unwrap_err().contains("render thread stopped"));
}

#[test]
fn replies_properties_and_errors() {
    let rig = Rig::new();
    rig.player.observe("pause").unwrap();
    rig.event(|e| {
        *e == Event::Property {
            name: "pause".into(),
            json: "false".into(),
        }
    });
    rig.player.set_property("pause", "yes", 5).unwrap();
    rig.event(|e| {
        *e == Event::Property {
            name: "pause".into(),
            json: "true".into(),
        }
    });
    rig.player
        .command(&["no-such-command".into()], 6)
        .unwrap_err();
    rig.player
        .command(&["seek".into(), "nonsense".into()], 0)
        .unwrap_err();
    rig.player
        .command(&["loadfile".into(), "C:\\нет такого файла.mkv".into()], 8)
        .unwrap();
    let Event::EndFile {
        reason: 4,
        error: Some(_),
        ..
    } = rig.event(|e| matches!(e, Event::EndFile { reason: 4, .. }))
    else {
        unreachable!()
    };
}

#[test]
fn a_bad_library_is_an_error() {
    let dir = std::env::temp_dir().join("anime-dl-mpv-test Тест 日本");
    std::fs::create_dir_all(&dir).unwrap();
    let missing = versions(&dir.join("missing.dll").into()).unwrap_err().0;
    assert!(missing.contains("could not be loaded"), "{missing}");
    let text = dir.join("text.dll");
    std::fs::write(&text, "not a library").unwrap();
    assert!(versions(&text.into()).is_err());
    let other = versions(&"C:\\Windows\\System32\\version.dll".into())
        .unwrap_err()
        .0;
    assert!(other.contains("has no mpv_"), "{other}");
    // A folder that isn't in the system's code page.
    let copy = dir.join("libmpv-2.dll");
    std::fs::copy(library(), &copy).unwrap();
    let found = versions(&copy.into()).unwrap();
    assert!(found[0].1.contains("mpv"), "{found:?}");
    assert!(found[2].1.contains("-Dgpl=false"), "{found:?}");
}

#[test]
fn an_unknown_adapter_is_an_error() {
    assert!(Gpu::new(NO_ADAPTER)
        .err()
        .unwrap()
        .0
        .contains("no graphics adapter"));
}

#[test]
fn the_self_test_passes() {
    let report = selftest::run(library(), adapter()).unwrap();
    assert!(report.frames >= 5 && report.colors >= 8);
    assert_eq!(report.software, adapter() == Adapter::Software);
}
