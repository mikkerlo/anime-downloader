//! The part of libmpv's C API the module uses, bound at run time.
//!
//! The library is loaded by full path instead of being linked: a missing or
//! broken file becomes an error the app can show, and the user can replace it,
//! as the LGPL requires. Constants are from mpv 0.42's `client.h`, `render.h`
//! and `render_d3d11.h`.

use crate::error::{err, Context, Error, Result};
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr, CString, OsStr};
use std::os::windows::ffi::OsStrExt;
use std::sync::{Mutex, OnceLock};
use windows::core::{PCSTR, PCWSTR};
use windows::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
};

pub enum Handle {}
pub enum RenderContext {}

pub const FORMAT_NONE: c_int = 0;
pub const FORMAT_STRING: c_int = 1;
pub const FORMAT_FLAG: c_int = 3;
pub const FORMAT_INT64: c_int = 4;
pub const FORMAT_DOUBLE: c_int = 5;
pub const FORMAT_NODE: c_int = 6;
pub const FORMAT_NODE_ARRAY: c_int = 7;
pub const FORMAT_NODE_MAP: c_int = 8;

pub const EVENT_NONE: c_int = 0;
pub const EVENT_SHUTDOWN: c_int = 1;
pub const EVENT_LOG_MESSAGE: c_int = 2;
pub const EVENT_SET_PROPERTY_REPLY: c_int = 4;
pub const EVENT_COMMAND_REPLY: c_int = 5;
pub const EVENT_START_FILE: c_int = 6;
pub const EVENT_END_FILE: c_int = 7;
pub const EVENT_FILE_LOADED: c_int = 8;
pub const EVENT_SEEK: c_int = 20;
pub const EVENT_PLAYBACK_RESTART: c_int = 21;
pub const EVENT_PROPERTY_CHANGE: c_int = 22;
pub const EVENT_QUEUE_OVERFLOW: c_int = 24;

pub const RENDER_PARAM_INVALID: c_int = 0;
pub const RENDER_PARAM_API_TYPE: c_int = 1;
pub const RENDER_PARAM_SKIP_RENDERING: c_int = 13;
pub const RENDER_PARAM_D3D11_INIT_PARAMS: c_int = 21;
pub const RENDER_PARAM_D3D11_FBO: c_int = 22;
pub const RENDER_UPDATE_FRAME: u64 = 1;

pub const ERROR_OPTION_NOT_FOUND: c_int = -5;

/// Client API 2.6 added the D3D11 render API (mpv 0.42).
const MIN_API: (u32, u32) = (2, 6);

#[repr(C)]
pub struct RawEvent {
    pub event_id: c_int,
    pub error: c_int,
    pub reply_userdata: u64,
    pub data: *mut c_void,
}

#[repr(C)]
pub struct RawProperty {
    pub name: *const c_char,
    pub format: c_int,
    pub data: *mut c_void,
}

#[repr(C)]
pub struct RawLog {
    pub prefix: *const c_char,
    pub level: *const c_char,
    pub text: *const c_char,
    pub log_level: c_int,
}

#[repr(C)]
pub struct RawStartFile {
    pub playlist_entry_id: i64,
}

#[repr(C)]
pub struct RawEndFile {
    pub reason: c_int,
    pub error: c_int,
    pub playlist_entry_id: i64,
    pub playlist_insert_id: i64,
    pub playlist_insert_num_entries: c_int,
}

#[repr(C)]
pub struct RawNode {
    pub u: RawNodeValue,
    pub format: c_int,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub union RawNodeValue {
    pub string: *mut c_char,
    pub flag: c_int,
    pub int64: i64,
    pub double: f64,
    pub list: *mut RawNodeList,
}

#[repr(C)]
pub struct RawNodeList {
    pub num: c_int,
    pub values: *mut RawNode,
    pub keys: *mut *mut c_char,
}

#[repr(C)]
pub struct RenderParam {
    pub kind: c_int,
    pub data: *mut c_void,
}

#[repr(C)]
pub struct D3d11InitParams {
    pub device: *mut c_void,
}

#[repr(C)]
pub struct D3d11Fbo {
    pub tex: *mut c_void,
}

pub type UpdateFn = unsafe extern "C" fn(*mut c_void);

macro_rules! bind {
    ($($field:ident = $name:literal: fn($($arg:ty),*) $(-> $ret:ty)?;)*) => {
        /// libmpv's functions. The library is never unloaded, so they stay valid.
        #[derive(Clone, Copy)]
        pub struct Lib { $(pub $field: unsafe extern "C" fn($($arg),*) $(-> $ret)?,)* }

        impl Lib {
            fn bind(symbol: impl Fn(&CStr) -> Option<unsafe extern "system" fn() -> isize>) -> Result<Lib> {
                Ok(Lib { $($field: {
                    let name = CString::new($name).expect("no NUL in a symbol name");
                    let address = symbol(&name)
                        .ok_or_else(|| Error(format!("this libmpv has no {}", $name)))?;
                    // SAFETY: the signature is the one in mpv's header for this symbol.
                    unsafe { std::mem::transmute::<
                        unsafe extern "system" fn() -> isize,
                        unsafe extern "C" fn($($arg),*) $(-> $ret)?,
                    >(address) }
                },)* })
            }
        }
    };
}

bind! {
    client_api_version = "mpv_client_api_version": fn() -> u32;
    error_string = "mpv_error_string": fn(c_int) -> *const c_char;
    free = "mpv_free": fn(*mut c_void);
    free_node_contents = "mpv_free_node_contents": fn(*mut RawNode);
    create = "mpv_create": fn() -> *mut Handle;
    initialize = "mpv_initialize": fn(*mut Handle) -> c_int;
    terminate_destroy = "mpv_terminate_destroy": fn(*mut Handle);
    set_option_string = "mpv_set_option_string": fn(*mut Handle, *const c_char, *const c_char) -> c_int;
    request_log_messages = "mpv_request_log_messages": fn(*mut Handle, *const c_char) -> c_int;
    command_async = "mpv_command_async": fn(*mut Handle, u64, *mut *const c_char) -> c_int;
    set_property_async = "mpv_set_property_async": fn(*mut Handle, u64, *const c_char, c_int, *mut c_void) -> c_int;
    set_property = "mpv_set_property": fn(*mut Handle, *const c_char, c_int, *mut c_void) -> c_int;
    get_property = "mpv_get_property": fn(*mut Handle, *const c_char, c_int, *mut c_void) -> c_int;
    observe_property = "mpv_observe_property": fn(*mut Handle, u64, *const c_char, c_int) -> c_int;
    wait_event = "mpv_wait_event": fn(*mut Handle, f64) -> *mut RawEvent;
    wakeup = "mpv_wakeup": fn(*mut Handle);
    render_context_create = "mpv_render_context_create": fn(*mut *mut RenderContext, *mut Handle, *mut RenderParam) -> c_int;
    render_context_set_update_callback = "mpv_render_context_set_update_callback": fn(*mut RenderContext, Option<UpdateFn>, *mut c_void);
    render_context_update = "mpv_render_context_update": fn(*mut RenderContext) -> u64;
    render_context_render = "mpv_render_context_render": fn(*mut RenderContext, *mut RenderParam) -> c_int;
    render_context_report_swap = "mpv_render_context_report_swap": fn(*mut RenderContext);
    render_context_free = "mpv_render_context_free": fn(*mut RenderContext);
}

impl Lib {
    /// Loads the library at `path`, once per path and for the life of the process.
    pub fn load(path: &OsStr) -> Result<Lib> {
        static LOADED: OnceLock<Mutex<HashMap<Vec<u16>, Lib>>> = OnceLock::new();
        let wide: Vec<u16> = path.encode_wide().chain([0]).collect();
        let mut loaded = LOADED
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(lib) = loaded.get(&wide) {
            return Ok(*lib);
        }
        // Its own folder and System32 only, so no other DLL can stand in for one it imports.
        // SAFETY: `wide` ends in NUL and outlives the call.
        let module = unsafe {
            LoadLibraryExW(
                PCWSTR(wide.as_ptr()),
                None,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        }
        .context("libmpv could not be loaded")?;
        // SAFETY: the module stays loaded, and each name ends in NUL.
        let lib = Lib::bind(|name| unsafe { GetProcAddress(module, PCSTR(name.as_ptr().cast())) })?;
        let (major, minor) = lib.api_version();
        if major != MIN_API.0 || minor < MIN_API.1 {
            return err(format!(
                "libmpv's client API is {major}.{minor}, and {}.{} is needed",
                MIN_API.0, MIN_API.1
            ));
        }
        loaded.insert(wide, lib);
        Ok(lib)
    }

    pub fn api_version(&self) -> (u32, u32) {
        // SAFETY: takes nothing and can be called at any time.
        let v = unsafe { (self.client_api_version)() };
        (v >> 16, v & 0xffff)
    }

    /// `code` as an error when negative, else `Ok`.
    pub fn check(&self, code: c_int, step: &str) -> Result<()> {
        if code >= 0 {
            return Ok(());
        }
        // SAFETY: returns a static string for every code.
        let text = unsafe { CStr::from_ptr((self.error_string)(code)) };
        err(format!("{step}: {}", text.to_string_lossy()))
    }
}

/// `None` for a null pointer. mpv's strings are UTF-8, apart from odd file names.
///
/// # Safety
/// `p` is null or points at a NUL-terminated string that lives through the call.
pub unsafe fn text(p: *const c_char) -> Option<String> {
    // SAFETY: the caller's promise.
    (!p.is_null()).then(|| unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned())
}

pub fn cstring(s: &str) -> Result<CString> {
    CString::new(s).map_err(|_| Error(format!("a NUL inside {s:?}")))
}
