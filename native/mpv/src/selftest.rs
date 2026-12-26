//! Proves that a library file can draw here: a generated picture goes through
//! mpv, a shared texture and a second device, and is read back.

use crate::error::{err, Context, Error, Result};
use crate::gpu::{Adapter, Gpu};
use crate::player::{Config, Event, Frame, Player, Sink};
use std::ffi::OsString;
use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use windows::core::Interface;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Graphics::Direct3D11::*;

const LIMIT: Duration = Duration::from_secs(20);

pub struct Report {
    pub adapter: String,
    pub software: bool,
    pub frames: u32,
    pub colors: u32,
}

enum Message {
    Frame(Frame),
    Event(Event),
}
struct Channel(Mutex<Sender<Message>>);
impl Sink for Channel {
    fn frame(&self, frame: Frame) {
        let _ = self.0.lock().map(|s| s.send(Message::Frame(frame)));
    }
    fn event(&self, event: Event) {
        let _ = self.0.lock().map(|s| s.send(Message::Event(event)));
    }
}

pub fn run(library: OsString, adapter: Adapter) -> Result<Report> {
    let options = [
        ("config", "no"),
        ("vo", "libmpv"),
        ("ao", "null"),
        ("?load-scripts", "no"),
        ("?ytdl", "no"),
        ("terminal", "no"),
        ("hwdec", "no"),
    ];
    let (sender, received) = channel();
    let (width, height) = (320, 180);
    let player = Player::new(
        Config {
            library,
            options: options.map(|(k, v)| (k.into(), v.into())).into(),
            adapter,
            width,
            height,
        },
        Box::new(Channel(Mutex::new(sender))),
    )?;
    let reader = Gpu::new(adapter)?;
    player.attach(std::process::id())?;
    player.command(
        &[
            "loadfile".into(),
            "av://lavfi:testsrc2=size=320x180:rate=25:duration=30".into(),
        ],
        0,
    )?;
    let (start, mut frames, mut colors) = (Instant::now(), 0, 0);
    let mut problem = String::from("no picture arrived");
    while frames < 5 || colors < 8 {
        let left = LIMIT
            .checked_sub(start.elapsed())
            .ok_or_else(|| Error(problem.clone()))?;
        match received
            .recv_timeout(left)
            .map_err(|_| Error(problem.clone()))?
        {
            Message::Frame(f) => {
                colors = count_colors(&reader, &f)?;
                problem = format!("the picture has only {colors} colours");
                frames += 1;
                player.ring_passed(f.ring);
                player.release(f.ring, f.slot);
            }
            Message::Event(Event::RenderFailed { message }) => return err(message),
            Message::Event(Event::EndFile { error: Some(e), .. }) => return err(e),
            Message::Event(Event::Log { level, text, .. })
                if level == "error" || level == "fatal" =>
            {
                problem = text
            }
            Message::Event(_) => {}
        }
    }
    let info = player.adapter();
    Ok(Report {
        adapter: info.name,
        software: info.software,
        frames,
        colors,
    })
}

/// Opens the frame's handle on another device, as the page does, and counts the
/// different pixels in it.
pub fn count_colors(gpu: &Gpu, frame: &Frame) -> Result<u32> {
    // SAFETY: the handle is a value of this process, and mapped memory is read
    // within `height` rows of `RowPitch` bytes.
    unsafe {
        let device: ID3D11Device1 = gpu.device.cast().context("ID3D11Device1")?;
        let shared: ID3D11Texture2D = device
            .OpenSharedResource1(HANDLE(frame.handle as usize as *mut _))
            .context("OpenSharedResource1")?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        shared.GetDesc(&mut desc);
        if (desc.Width, desc.Height) != (frame.width, frame.height) {
            return err(format!(
                "the texture is {}x{}, not {}x{}",
                desc.Width, desc.Height, frame.width, frame.height
            ));
        }
        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.MiscFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        let mut copy = None;
        gpu.device
            .CreateTexture2D(&desc, None, Some(&mut copy))
            .context("CreateTexture2D")?;
        let copy: ID3D11Texture2D =
            copy.ok_or_else(|| Error("CreateTexture2D returned nothing".into()))?;
        let context = gpu
            .device
            .GetImmediateContext()
            .context("GetImmediateContext")?;
        context.CopyResource(&copy, &shared);
        let mut map = D3D11_MAPPED_SUBRESOURCE::default();
        context
            .Map(&copy, 0, D3D11_MAP_READ, 0, Some(&mut map))
            .context("Map")?;
        let mut colors = std::collections::HashSet::<u32>::new();
        for y in 0..desc.Height as usize {
            let row = map
                .pData
                .cast::<u8>()
                .add(y * map.RowPitch as usize)
                .cast::<u32>();
            colors.extend(std::slice::from_raw_parts(row, desc.Width as usize));
        }
        context.Unmap(&copy, 0);
        Ok(colors.len() as u32)
    }
}
