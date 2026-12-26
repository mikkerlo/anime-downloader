//! libmpv for the app's own player (#824). Windows only.
//!
//! It is loaded in a utility process and nowhere else. mpv renders into D3D11
//! textures, and a handle to each one is duplicated into the page's process, so
//! frames reach the page without passing through main. `docs/mpv.md` explains
//! why, and lists the rules `share.rs` keeps for those handles.

#![cfg(windows)]
#![deny(unsafe_op_in_unsafe_fn)]

// In a test build nothing calls the functions that `#[napi]` exports.
#[cfg_attr(test, allow(dead_code))]
mod addon;
pub mod error;
pub mod gpu;
pub mod libmpv;
pub mod node;
pub mod player;
pub mod selftest;
pub mod share;
