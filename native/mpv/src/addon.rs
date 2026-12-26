//! The JavaScript side. `native/mpv/index.d.ts` describes it for TypeScript.

use crate::error::Error;
use crate::gpu::{Adapter, AdapterInfo};
use crate::player::{self, Config, Event, Frame, Player, Sink};
use crate::selftest;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;

type Callback<T> = ThreadsafeFunction<T, (), T, Status, false, true>;

fn js(e: Error) -> napi::Error {
    napi::Error::from_reason(e.0)
}

#[napi(object)]
pub struct JsAdapter {
    pub software: Option<bool>,
    pub vendor_id: Option<u32>,
    pub device_id: Option<u32>,
    pub sub_sys_id: Option<u32>,
    pub revision: Option<u32>,
}

impl From<Option<JsAdapter>> for Adapter {
    fn from(a: Option<JsAdapter>) -> Adapter {
        match a {
            Some(JsAdapter {
                software: Some(true),
                ..
            }) => Adapter::Software,
            Some(JsAdapter {
                vendor_id: Some(vendor),
                device_id: Some(device),
                sub_sys_id,
                revision,
                ..
            }) => Adapter::Ids {
                vendor,
                device,
                sub_sys: sub_sys_id.unwrap_or(0),
                revision: revision.unwrap_or(0),
            },
            _ => Adapter::Default,
        }
    }
}

#[napi(object)]
pub struct JsAdapterInfo {
    pub name: String,
    pub luid: String,
    pub software: bool,
}

impl From<AdapterInfo> for JsAdapterInfo {
    fn from(i: AdapterInfo) -> Self {
        JsAdapterInfo {
            name: i.name,
            luid: i.luid,
            software: i.software,
        }
    }
}

#[napi(object)]
pub struct JsFrame {
    pub ring: u32,
    pub slot: u32,
    pub handle: BigInt,
    pub width: u32,
    pub height: u32,
    pub seq: f64,
}

#[napi(object)]
#[derive(Default)]
pub struct JsEvent {
    pub r#type: String,
    pub id: Option<f64>,
    pub name: Option<String>,
    pub json: Option<String>,
    pub entry: Option<f64>,
    pub reason: Option<i32>,
    pub error: Option<String>,
    pub level: Option<String>,
    pub text: Option<String>,
}

impl From<Event> for JsEvent {
    fn from(e: Event) -> JsEvent {
        let of = |t: &str| JsEvent {
            r#type: t.into(),
            ..Default::default()
        };
        match e {
            Event::Reply { id, error } => JsEvent {
                id: Some(id as f64),
                error,
                ..of("reply")
            },
            Event::Property { name, json } => JsEvent {
                name: Some(name),
                json: Some(json),
                ..of("property")
            },
            Event::StartFile { entry } => JsEvent {
                entry: Some(entry as f64),
                ..of("start-file")
            },
            Event::FileLoaded => of("file-loaded"),
            Event::Seek => of("seek"),
            Event::PlaybackRestart => of("playback-restart"),
            Event::EndFile {
                entry,
                reason,
                error,
            } => JsEvent {
                entry: Some(entry as f64),
                reason: Some(reason),
                error,
                ..of("end-file")
            },
            Event::Log {
                level,
                prefix,
                text,
            } => JsEvent {
                level: Some(level),
                name: Some(prefix),
                text: Some(text),
                ..of("log")
            },
            Event::PageLost => of("page-lost"),
            Event::RenderFailed { message } => JsEvent {
                error: Some(message),
                ..of("render-failed")
            },
            Event::Overflow => of("overflow"),
            Event::Shutdown => of("shutdown"),
        }
    }
}

struct Callbacks {
    frame: Callback<JsFrame>,
    event: Callback<JsEvent>,
}

impl Sink for Callbacks {
    fn frame(&self, f: Frame) {
        let frame = JsFrame {
            ring: f.ring,
            slot: f.slot,
            handle: f.handle.into(),
            width: f.width,
            height: f.height,
            seq: f.seq as f64,
        };
        self.frame
            .call(frame, ThreadsafeFunctionCallMode::NonBlocking);
    }
    fn event(&self, e: Event) {
        self.event
            .call(e.into(), ThreadsafeFunctionCallMode::NonBlocking);
    }
}

#[napi(object)]
pub struct JsConfig {
    pub library: String,
    /// `[name, value]` pairs, set in this order before mpv starts.
    pub options: Vec<Vec<String>>,
    pub adapter: Option<JsAdapter>,
    pub width: u32,
    pub height: u32,
}

#[napi(object)]
pub struct JsStats {
    pub delivered: f64,
    pub skipped: f64,
    pub remote_handles: u32,
}

#[napi]
pub struct MpvPlayer {
    player: Option<Player>,
}

#[napi]
impl MpvPlayer {
    #[napi(constructor)]
    pub fn new(
        config: JsConfig,
        on_frame: Callback<JsFrame>,
        on_event: Callback<JsEvent>,
    ) -> Result<Self> {
        let options = config
            .options
            .into_iter()
            .map(|pair| <[String; 2]>::try_from(pair).map(|[k, v]| (k, v)))
            .collect::<std::result::Result<_, _>>()
            .map_err(|_| napi::Error::from_reason("options are [name, value] pairs"))?;
        let config = Config {
            library: config.library.into(),
            options,
            adapter: config.adapter.into(),
            width: config.width,
            height: config.height,
        };
        let player = Player::new(
            config,
            Box::new(Callbacks {
                frame: on_frame,
                event: on_event,
            }),
        )
        .map_err(js)?;
        Ok(MpvPlayer {
            player: Some(player),
        })
    }

    fn get(&self) -> Result<&Player> {
        self.player
            .as_ref()
            .ok_or_else(|| napi::Error::from_reason("the player is closed"))
    }

    #[napi(getter)]
    pub fn adapter(&self) -> Result<JsAdapterInfo> {
        Ok(self.get()?.adapter().into())
    }
    #[napi]
    pub fn attach_page(&self, pid: u32) -> Result<()> {
        self.get()?.attach(pid).map_err(js)
    }

    // What the page sends can still arrive after `close`, and then means nothing.
    // Throwing there would be an uncaught error in the mpv process.

    #[napi]
    pub fn detach_page(&self) {
        if let Some(p) = &self.player {
            p.detach();
        }
    }
    #[napi]
    pub fn release(&self, ring: u32, slot: u32) {
        if let Some(p) = &self.player {
            p.release(ring, slot);
        }
    }
    #[napi]
    pub fn ring_passed(&self, ring: u32) {
        if let Some(p) = &self.player {
            p.ring_passed(ring);
        }
    }
    #[napi]
    pub fn resize(&self, width: u32, height: u32) {
        if let Some(p) = &self.player {
            p.resize(width, height);
        }
    }
    #[napi]
    pub fn set_visible(&self, visible: bool) {
        if let Some(p) = &self.player {
            p.set_visible(visible);
        }
    }

    #[napi]
    pub fn rebuild(&self, adapter: Option<JsAdapter>) -> Result<JsAdapterInfo> {
        self.get()?
            .rebuild(adapter.into())
            .map(Into::into)
            .map_err(js)
    }
    #[napi]
    pub fn command(&self, args: Vec<String>, id: Option<u32>) -> Result<()> {
        self.get()?
            .command(&args, id.unwrap_or(0).into())
            .map_err(js)
    }
    #[napi]
    pub fn set_property(&self, name: String, value: String, id: Option<u32>) -> Result<()> {
        self.get()?
            .set_property(&name, &value, id.unwrap_or(0).into())
            .map_err(js)
    }
    #[napi]
    pub fn get_property(&self, name: String) -> Result<String> {
        self.get()?.get_property(&name).map_err(js)
    }
    #[napi]
    pub fn observe(&self, name: String) -> Result<()> {
        self.get()?.observe(&name).map_err(js)
    }
    #[napi]
    pub fn stats(&self) -> Result<JsStats> {
        let s = self.get()?.stats();
        Ok(JsStats {
            delivered: s.delivered as f64,
            skipped: s.skipped as f64,
            remote_handles: s.remote_handles as u32,
        })
    }
    /// Returns once mpv has let go of its files. Safe to call twice.
    #[napi]
    pub fn close(&mut self) {
        self.player = None;
    }
}

#[napi(object)]
pub struct JsVersions {
    pub mpv: String,
    pub ffmpeg: String,
    pub configuration: String,
}

#[napi]
pub fn versions(library: String) -> Result<JsVersions> {
    let mut found = player::versions(&library.into())
        .map_err(js)?
        .into_iter()
        .map(|(_, json)| json);
    let mut next = || {
        found
            .next()
            .unwrap_or_default()
            .trim_matches('"')
            .to_string()
    };
    Ok(JsVersions {
        mpv: next(),
        ffmpeg: next(),
        configuration: next(),
    })
}

#[napi(object)]
pub struct JsReport {
    pub adapter: String,
    pub software: bool,
    pub frames: u32,
    pub colors: u32,
}

#[napi]
pub fn self_test(library: String, adapter: Option<JsAdapter>) -> Result<JsReport> {
    let r = selftest::run(library.into(), adapter.into()).map_err(js)?;
    Ok(JsReport {
        adapter: r.adapter,
        software: r.software,
        frames: r.frames,
        colors: r.colors,
    })
}
