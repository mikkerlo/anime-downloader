//! The D3D11 device mpv renders and decodes on, and the fence that says a frame
//! is finished.

use crate::error::{err, Context, Error, Result};
use windows::core::Interface;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HMODULE, WAIT_OBJECT_0};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::*;
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

/// Which graphics adapter to use. It has to be the one Chromium draws with, or
/// the page can't import the textures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Adapter {
    /// Windows' first adapter.
    Default,
    /// The first adapter with these ids. Electron reports the ids of Chromium's
    /// active adapter (`app.getGPUInfo`), but not its LUID.
    Ids {
        vendor: u32,
        device: u32,
        sub_sys: u32,
        revision: u32,
    },
    /// The software device, for CI runners without a graphics card.
    Software,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdapterInfo {
    pub name: String,
    /// `high,low` in decimal, as Chromium's `--use-adapter-luid` takes it.
    pub luid: String,
    pub software: bool,
}

pub struct Gpu {
    pub device: ID3D11Device,
    pub info: AdapterInfo,
    context: ID3D11DeviceContext4,
    fence: ID3D11Fence,
    done: HANDLE,
    value: u64,
}

// SAFETY: D3D11 devices are free-threaded. The context and the fence are used only
// by the render thread, which owns the `Gpu` once it is built.
unsafe impl Send for Gpu {}

/// Longer than any frame takes. Past it, the graphics device is stuck.
const FRAME_LIMIT_MS: u32 = 2000;

fn pick(adapter: Adapter) -> Result<IDXGIAdapter1> {
    // SAFETY: plain COM calls on interfaces that live through the function.
    unsafe {
        let factory: IDXGIFactory4 = CreateDXGIFactory1().context("CreateDXGIFactory1")?;
        if adapter == Adapter::Software {
            return factory.EnumWarpAdapter().context("EnumWarpAdapter");
        }
        for i in 0.. {
            let Ok(found) = factory.EnumAdapters1(i) else {
                break;
            };
            let Adapter::Ids {
                vendor,
                device,
                sub_sys,
                revision,
            } = adapter
            else {
                return Ok(found);
            };
            let d = found.GetDesc1().context("GetDesc1")?;
            if (d.VendorId, d.DeviceId, d.SubSysId, d.Revision)
                == (vendor, device, sub_sys, revision)
            {
                return Ok(found);
            }
        }
    }
    err(format!("no graphics adapter matches {adapter:?}"))
}

impl Gpu {
    pub fn new(adapter: Adapter) -> Result<Gpu> {
        let adapter = pick(adapter)?;
        // SAFETY: plain COM calls; out parameters are checked before use.
        unsafe {
            let desc = adapter.GetDesc1().context("GetDesc1")?;
            let len = desc
                .Description
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(desc.Description.len());
            let info = AdapterInfo {
                name: String::from_utf16_lossy(&desc.Description[..len]),
                luid: format!("{},{}", desc.AdapterLuid.HighPart, desc.AdapterLuid.LowPart),
                software: DXGI_ADAPTER_FLAG(desc.Flags as i32).0 & DXGI_ADAPTER_FLAG_SOFTWARE.0
                    != 0,
            };
            let (device, context) = create(&adapter, D3D11_CREATE_DEVICE_VIDEO_SUPPORT)
                // The software device can't decode video.
                .or_else(|_| create(&adapter, D3D11_CREATE_DEVICE_FLAG(0)))
                .context("D3D11CreateDevice")?;
            let device5: ID3D11Device5 = device.cast().context("ID3D11Device5")?;
            let mut fence: Option<ID3D11Fence> = None;
            device5
                .CreateFence(0, D3D11_FENCE_FLAG_NONE, &mut fence)
                .context("CreateFence")?;
            let done = CreateEventW(None, false, false, None).context("CreateEventW")?;
            Ok(Gpu {
                context: context.cast().context("ID3D11DeviceContext4")?,
                fence: fence.ok_or_else(|| Error("CreateFence returned nothing".into()))?,
                device,
                info,
                done,
                value: 0,
            })
        }
    }

    /// Returns once the graphics card has finished everything submitted so far.
    /// Chromium reads the texture without a lock, so a frame is handed over only
    /// after this.
    pub fn finish(&mut self) -> Result<()> {
        self.value += 1;
        // SAFETY: the fence, context and event belong to `self`.
        unsafe {
            self.context
                .Signal(&self.fence, self.value)
                .context("Signal")?;
            self.context.Flush();
            self.fence
                .SetEventOnCompletion(self.value, self.done)
                .context("SetEventOnCompletion")?;
            if WaitForSingleObject(self.done, FRAME_LIMIT_MS) != WAIT_OBJECT_0 {
                return err("the graphics card did not finish a frame in time");
            }
        }
        self.lost()
    }

    /// `Err` once the device is gone: a driver update, a reset, a removed card.
    pub fn lost(&self) -> Result<()> {
        // SAFETY: a plain query.
        unsafe { self.device.GetDeviceRemovedReason() }.context("the graphics device was lost")
    }
}

impl Drop for Gpu {
    fn drop(&mut self) {
        // SAFETY: created in `new` and closed only here.
        let _ = unsafe { CloseHandle(self.done) };
    }
}

unsafe fn create(
    adapter: &IDXGIAdapter1,
    extra: D3D11_CREATE_DEVICE_FLAG,
) -> windows::core::Result<(ID3D11Device, ID3D11DeviceContext)> {
    let (mut device, mut context) = (None, None);
    // SAFETY: the out parameters are filled on success.
    unsafe {
        D3D11CreateDevice(
            adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | extra,
            Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0]),
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
    }
    Ok((
        device.expect("set on success"),
        context.expect("set on success"),
    ))
}
