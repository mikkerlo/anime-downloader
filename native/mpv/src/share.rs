//! Textures shared with the page's process, and the handles that live there.
//!
//! The rules (#824):
//! - Only this module closes a handle it made in the page's process, and it
//!   closes each one exactly once. Electron's import makes a copy of its own.
//! - Every ring of textures has a number. When the size changes, the old ring is
//!   retired, and its handles are closed only once the page has said that it is
//!   past that number: a frame that names one may still be waiting in the port,
//!   and Windows hands a closed handle's value out again quickly.
//! - When the page goes away, every handle still open in its process is closed,
//!   imported or not. A reload can keep the process.
//! - A texture is never taken back from a page that is still there. With none
//!   free, the frame is skipped.

use crate::error::{err, Context, Error, Result};
use windows::core::Interface;
use windows::Win32::Foundation::{
    CloseHandle, DuplicateHandle, DUPLICATE_CLOSE_SOURCE, DUPLICATE_SAME_ACCESS, HANDLE,
    WAIT_OBJECT_0,
};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{
    IDXGIResource1, DXGI_SHARED_RESOURCE_READ, DXGI_SHARED_RESOURCE_WRITE,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, WaitForSingleObject, PROCESS_DUP_HANDLE, PROCESS_SYNCHRONIZE,
};

/// Textures in a ring. They are made when first needed, so usually two or three exist.
pub const RING_SIZE: usize = 6;
/// Retired rings that may wait for the page. Past it, the size stays as it is
/// until the page catches up, so that dragging a window edge can't fill the memory.
const MAX_RETIRED: usize = 2;

/// The page's process. Held open so that Windows can't give its id to another one.
struct PageProcess(HANDLE);

impl PageProcess {
    fn open(pid: u32) -> Result<Self> {
        // SAFETY: a plain call; the handle is closed in `drop`.
        let page = unsafe { OpenProcess(PROCESS_DUP_HANDLE | PROCESS_SYNCHRONIZE, false, pid) }
            .context("opening the page's process")
            .map(Self)?;
        // An ended process can still be opened while somebody holds a handle to it.
        // SAFETY: the handle is open, and the call doesn't wait.
        if unsafe { WaitForSingleObject(page.0, 0) } == WAIT_OBJECT_0 {
            return err("the page's process has ended");
        }
        Ok(page)
    }
}

impl Drop for PageProcess {
    fn drop(&mut self) {
        // SAFETY: opened in `open` and closed only here.
        let _ = unsafe { CloseHandle(self.0) };
    }
}

struct Slot {
    texture: ID3D11Texture2D,
    /// The handle's value in the page's process.
    remote: HANDLE,
    busy: bool,
}

struct Ring {
    number: u32,
    size: (u32, u32),
    slots: Vec<Slot>,
}

/// One texture to draw the next frame into.
pub struct Target {
    pub texture: ID3D11Texture2D,
    pub ring: u32,
    pub slot: u32,
    pub handle: u64,
    pub size: (u32, u32),
    page: u64,
}

/// Everything shared with one page at a time.
pub struct Share {
    page: Option<PageProcess>,
    /// Counts attached pages, so a frame drawn for an earlier one is dropped.
    page_count: u64,
    ring: Option<Ring>,
    retired: Vec<Ring>,
    next_ring: u32,
    /// Handles open in the page's process.
    open: usize,
}

// SAFETY: D3D11 textures are free-threaded, and handles are plain values. The
// player keeps the whole struct behind a mutex.
unsafe impl Send for Share {}

impl Default for Share {
    fn default() -> Self {
        Self {
            page: None,
            page_count: 0,
            ring: None,
            retired: Vec::new(),
            next_ring: 1,
            open: 0,
        }
    }
}

impl Share {
    pub fn attach(&mut self, pid: u32) -> Result<()> {
        self.detach();
        self.page = Some(PageProcess::open(pid)?);
        self.page_count += 1;
        Ok(())
    }

    /// The page is gone, or its port has closed: closes every handle in its process.
    pub fn detach(&mut self) {
        for ring in self
            .ring
            .take()
            .into_iter()
            .chain(std::mem::take(&mut self.retired))
        {
            self.close(ring);
        }
        self.page = None;
    }

    /// Drops the current ring as a size change does. For a new graphics device,
    /// which can't draw into the old one's textures.
    pub fn retire(&mut self) {
        self.retired.extend(self.ring.take());
    }

    /// The page has received a frame of ring `number`, so none of an older ring
    /// can follow.
    pub fn passed(&mut self, number: u32) {
        let (old, keep) = std::mem::take(&mut self.retired)
            .into_iter()
            .partition(|r| r.number < number);
        self.retired = keep;
        for ring in old {
            self.close(ring);
        }
    }

    /// The page has finished with a texture.
    pub fn release(&mut self, ring: u32, slot: u32) {
        // A retired ring is not drawn into again, so its releases mean nothing.
        if let Some(r) = self.ring.as_mut().filter(|r| r.number == ring) {
            if let Some(s) = r.slots.get_mut(slot as usize) {
                s.busy = false;
            }
        }
    }

    pub fn has_page(&self) -> bool {
        self.page.is_some()
    }

    pub fn remote_handles(&self) -> usize {
        self.open
    }

    /// The size textures have now, which lags behind the wanted one while the page
    /// catches up.
    pub fn size(&self) -> Option<(u32, u32)> {
        self.ring.as_ref().map(|r| r.size)
    }

    /// A texture to draw into, or `None` when there is no page or the page still
    /// holds them all. A page whose process has ended is detached.
    pub fn acquire(&mut self, device: &ID3D11Device, size: (u32, u32)) -> Result<Option<Target>> {
        let Some(page) = &self.page else {
            return Ok(None);
        };
        let changed = self.ring.as_ref().is_none_or(|r| r.size != size);
        if changed && (self.ring.is_none() || self.retired.len() < MAX_RETIRED) {
            self.retired.extend(self.ring.take());
            self.ring = Some(Ring {
                number: self.next_ring,
                size,
                slots: Vec::new(),
            });
            self.next_ring += 1;
        }
        let ring = self.ring.as_mut().expect("set above");
        let index = match ring.slots.iter().position(|s| !s.busy) {
            Some(i) => i,
            None if ring.slots.len() < RING_SIZE => {
                let Some(slot) = Slot::new(device, ring.size, page)? else {
                    self.detach();
                    return Ok(None);
                };
                ring.slots.push(slot);
                self.open += 1;
                ring.slots.len() - 1
            }
            None => return Ok(None),
        };
        let slot = &mut ring.slots[index];
        slot.busy = true;
        Ok(Some(Target {
            texture: slot.texture.clone(),
            ring: ring.number,
            slot: index as u32,
            handle: slot.remote.0 as usize as u64,
            size: ring.size,
            page: self.page_count,
        }))
    }

    /// Whether the page this was drawn for is still there. A frame of a ring that
    /// was retired meanwhile is fine: its handle is open until the page is past it.
    pub fn deliverable(&self, target: &Target) -> bool {
        self.page.is_some() && self.page_count == target.page
    }

    fn close(&mut self, ring: Ring) {
        let Some(page) = &self.page else { return };
        for slot in ring.slots {
            // SAFETY: the value was made by `DuplicateHandle` in this process, and the
            // ring that held it is consumed here, so it is closed once. It fails only
            // when the process has ended, and then the handle is gone too.
            let _ = unsafe {
                DuplicateHandle(
                    page.0,
                    slot.remote,
                    HANDLE::default(),
                    std::ptr::null_mut(),
                    0,
                    false,
                    DUPLICATE_CLOSE_SOURCE,
                )
            };
            self.open -= 1;
        }
    }
}

impl Drop for Share {
    fn drop(&mut self) {
        self.detach();
    }
}

impl Slot {
    /// `None` when the page's process has ended.
    fn new(
        device: &ID3D11Device,
        (width, height): (u32, u32),
        page: &PageProcess,
    ) -> Result<Option<Slot>> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: (D3D11_RESOURCE_MISC_SHARED.0 | D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0)
                as u32,
        };
        // SAFETY: plain COM calls. The local handle is closed on every path below.
        unsafe {
            let mut texture = None;
            device
                .CreateTexture2D(&desc, None, Some(&mut texture))
                .context("CreateTexture2D")?;
            let texture: ID3D11Texture2D =
                texture.ok_or_else(|| Error("CreateTexture2D returned nothing".into()))?;
            let local = texture
                .cast::<IDXGIResource1>()
                .context("IDXGIResource1")?
                .CreateSharedHandle(
                    None,
                    DXGI_SHARED_RESOURCE_READ.0 | DXGI_SHARED_RESOURCE_WRITE.0,
                    None,
                )
                .context("CreateSharedHandle")?;
            let mut remote = HANDLE::default();
            let copied = DuplicateHandle(
                GetCurrentProcess(),
                local,
                page.0,
                &mut remote,
                0,
                false,
                DUPLICATE_SAME_ACCESS,
            );
            let _ = CloseHandle(local);
            // The one thing that can go wrong with a valid handle is the other process.
            Ok(copied.is_ok().then_some(Slot {
                texture,
                remote,
                busy: false,
            }))
        }
    }
}
