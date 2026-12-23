use tauri::{plugin::TauriPlugin, Runtime};

#[cfg(desktop)]
pub mod desktop;
#[cfg(test)]
mod fake;
#[cfg(mobile)]
pub mod phone;
pub mod satochip;
pub mod session;
pub mod transport;

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("smartcard").build()
}
