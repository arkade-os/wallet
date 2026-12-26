//! The commands of the page. README.md describes them.

use std::{sync::Arc, time::Duration};

use serde_json::{json, Value};
use tauri::{
    plugin::TauriPlugin, webview::PageLoadEvent, AppHandle, Manager, RunEvent, Runtime, WindowEvent,
};
use zeroize::Zeroizing;

#[cfg(desktop)]
mod desktop;
#[cfg(test)]
mod fake;
#[cfg(mobile)]
mod phone;
mod satochip;
mod session;
mod transport;

use satochip::{Algorithm, NewKeys, Opened};
use session::Sessions;
use transport::{Availability, Device};

fn sessions<R: Runtime>(app: &AppHandle<R>) -> Arc<Sessions<impl Device>> {
    #[cfg(desktop)]
    let sessions = app.state::<Arc<Sessions<desktop::Desktop>>>();
    #[cfg(mobile)]
    let sessions = app.state::<Arc<Sessions<phone::Phone<R>>>>();
    sessions.inner().clone()
}

fn check(valid: bool, otherwise: &str) -> Result<(), String> {
    match valid {
        true => Ok(()),
        false => Err(format!("FAILED: {otherwise}")),
    }
}

/// The page says what it wants, but it can choose neither an application nor a key.
fn check_target(card: &str, path: &str) -> Result<(), String> {
    let known = card == "satochip" && path == satochip::PATH;
    check(known, "unknown card or path")
}

fn check_pin(pin: &str) -> Result<(), String> {
    check((4..=16).contains(&pin.len()), "a PIN has 4 to 16 bytes")
}

fn read_hex(text: &str, bytes: &mut [u8]) -> Result<(), String> {
    let read = hex::decode_to_slice(text, bytes);
    check(read.is_ok(), "wrong hex or a wrong number of bytes")
}

fn read_32(text: &str) -> Result<[u8; 32], String> {
    let mut bytes = [0; 32];
    read_hex(text, &mut bytes).map(|()| bytes)
}

#[tauri::command]
async fn available<R: Runtime>(app: AppHandle<R>) -> Availability {
    sessions(&app).available().await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn open<R: Runtime>(
    app: AppHandle<R>,
    session: String,
    card: String,
    path: String,
    pin: Option<String>,
    last_try: Option<bool>,
    expected_identity: Option<String>,
    message: String,
    timeout_ms: u64,
) -> Result<Opened, String> {
    let pin = pin.map(Zeroizing::new);
    check_target(&card, &path)?;
    pin.as_deref().map_or(Ok(()), |pin| check_pin(pin))?;
    let identity = expected_identity.as_deref().map(read_32).transpose()?;
    let (wait, last_try) = (Duration::from_millis(timeout_ms), last_try.unwrap_or(false));
    let sessions = sessions(&app);
    let opening = sessions.open(session, &message, wait, identity, pin, last_try);
    opening.await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn setup<R: Runtime>(
    app: AppHandle<R>,
    session: String,
    card: String,
    path: String,
    pin: String,
    recovery_code: String,
    seed: String,
    last_try: Option<bool>,
    message: String,
    timeout_ms: u64,
) -> Result<Opened, String> {
    let [pin, recovery_code, seed_hex] = [pin, recovery_code, seed].map(Zeroizing::new);
    check_target(&card, &path)?;
    check_pin(&pin)?;
    let complete = recovery_code.len() == 16 && recovery_code.is_ascii();
    check(complete, "a recovery code has 16 characters")?;
    let mut seed = Zeroizing::new(vec![0; 64]);
    read_hex(&seed_hex, &mut seed)?;
    let keys = NewKeys {
        pin,
        recovery_code,
        seed,
        last_try: last_try.unwrap_or(false),
    };
    let wait = Duration::from_millis(timeout_ms);
    sessions(&app).setup(session, &message, wait, keys).await
}

#[tauri::command]
async fn sign<R: Runtime>(
    app: AppHandle<R>,
    session: String,
    algorithm: Algorithm,
    digest: String,
    message: Option<String>,
) -> Result<Value, String> {
    let digest = read_32(&digest)?;
    let sessions = sessions(&app);
    let signature = sessions.sign(&session, algorithm, &digest, message.as_deref());
    Ok(json!({ "signature": hex::encode(signature.await?) }))
}

#[tauri::command]
async fn close<R: Runtime>(
    app: AppHandle<R>,
    session: String,
    message: Option<String>,
    success: Option<bool>,
) {
    let (sessions, success) = (sessions(&app), success.unwrap_or(false));
    sessions.close(&session, message.as_deref(), success).await;
}

/// The page that opened the session is gone.
fn abandon<R: Runtime>(app: &AppHandle<R>) {
    tauri::async_runtime::spawn(sessions(app).abandon());
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("smartcard")
        .invoke_handler(tauri::generate_handler![
            available, open, setup, sign, close
        ])
        .setup(|app, _api| {
            #[cfg(desktop)]
            let device = desktop::Desktop::default();
            #[cfg(mobile)]
            let device = phone::Phone::register(&_api)?;
            app.manage(Arc::new(Sessions::new(device)));
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == PageLoadEvent::Started {
                abandon(webview.app_handle());
            }
        })
        .on_event(|app, event| match event {
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } if label == "main" => abandon(app),
            _ => {}
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_known_card_and_key_can_be_asked_for() {
        assert!(check_target("satochip", "m/86'/1'/0'/0/0").is_ok());
        for (card, path) in [("other", satochip::PATH), ("satochip", "m/86'/0'/0'/0/0")] {
            let expected = Err("FAILED: unknown card or path".into());
            assert_eq!(check_target(card, path), expected);
        }
    }

    #[test]
    fn secrets_have_a_size() {
        for (pin, valid) in [("123", false), ("éé", true), (&"1".repeat(17), false)] {
            assert_eq!(check_pin(pin).is_ok(), valid);
        }
        for (text, valid) in [
            ("00ff", true),
            ("00", false),
            ("00ff00", false),
            ("0x00", false),
        ] {
            assert_eq!(read_hex(text, &mut [0; 2]).is_ok(), valid);
        }
        assert_eq!(read_32(&"0a".repeat(32)), Ok([10; 32]));
    }
}
