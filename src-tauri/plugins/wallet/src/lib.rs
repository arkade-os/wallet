#[cfg(mobile)]
use serde_json::{json, Value};
#[cfg(desktop)]
use tauri::Emitter;
use tauri::{plugin::TauriPlugin, AppHandle, Manager, Runtime, WebviewWindow};
use zeroize::Zeroizing;
mod backup;
#[cfg(desktop)]
mod desktop_intents;

#[cfg(desktop)]
mod desktop_services;
#[cfg(desktop)]
#[cfg_attr(windows, path = "windows.rs")]
#[cfg_attr(unix, path = "unix_vault.rs")]
mod vault;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_wallet);

pub const SECRET_LIMIT: usize = 2560;
const UNAVAILABLE: &str = "UNAVAILABLE";

#[cfg(mobile)]
struct Mobile<R: Runtime>(tauri::plugin::PluginHandle<R>);

fn allowed_key(key: &str) -> Result<(), String> {
    match key {
        "encrypted_mnemonic" | "encrypted_private_key" => Ok(()),
        _ => Err("UNAVAILABLE: unsupported wallet secret".into()),
    }
}

/// Tauri ignores the port and the user info when it decides if a page is local. The host
/// keeps the window away from such addresses with this check.
pub fn is_local_url(url: &tauri::Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && matches!(
            (url.scheme(), url.host_str()),
            ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
        )
}

/// A rejection without a stable code can come from any library and may repeat the arguments.
#[cfg(any(mobile, test))]
fn rejection(code: Option<String>, detail: Option<String>) -> String {
    let stable = |code: &String| {
        !code.is_empty() && code.bytes().all(|byte| matches!(byte, b'A'..=b'Z' | b'_'))
    };
    match (code.filter(stable), detail) {
        (Some(code), Some(detail)) if detail != code => format!("{code}: {detail}"),
        (Some(code), _) => code,
        (None, _) => UNAVAILABLE.into(),
    }
}

#[cfg(mobile)]
async fn mobile<R: Runtime>(
    app: &AppHandle<R>,
    method: &str,
    args: Value,
) -> Result<Value, String> {
    use tauri::plugin::mobile::PluginInvokeError::InvokeRejected;
    app.state::<Mobile<R>>()
        .0
        .run_mobile_plugin_async(method, args)
        .await
        .map_err(|error| match error {
            InvokeRejected(response) => rejection(response.code, response.message),
            _ => UNAVAILABLE.into(),
        })
}

#[cfg(desktop)]
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| UNAVAILABLE.to_owned())?
}

#[tauri::command]
async fn secret_get<R: Runtime>(app: AppHandle<R>, key: String) -> Result<Option<String>, String> {
    allowed_key(&key)?;
    #[cfg(desktop)]
    return blocking(move || vault::secret_get(&app.config().identifier, &key)).await;
    #[cfg(mobile)]
    match mobile(&app, "secretGet", json!({ "key": key }))
        .await?
        .get("value")
    {
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(Value::Null) => Ok(None),
        _ => Err(UNAVAILABLE.into()),
    }
}

#[tauri::command]
async fn secret_set<R: Runtime>(
    app: AppHandle<R>,
    key: String,
    value: String,
) -> Result<(), String> {
    let value = Zeroizing::new(value);
    allowed_key(&key)?;
    if value.is_empty() || value.len() > SECRET_LIMIT {
        return Err("UNAVAILABLE: invalid wallet secret size".into());
    }
    #[cfg(desktop)]
    return blocking(move || vault::secret_set(&app.config().identifier, &key, value.as_bytes()))
        .await;
    #[cfg(mobile)]
    mobile(&app, "secretSet", json!({ "key": key, "value": &*value }))
        .await
        .map(drop)
}

#[tauri::command]
async fn secret_remove<R: Runtime>(app: AppHandle<R>, key: String) -> Result<(), String> {
    allowed_key(&key)?;
    #[cfg(desktop)]
    return blocking(move || vault::secret_remove(&app.config().identifier, &key)).await;
    #[cfg(mobile)]
    mobile(&app, "secretRemove", json!({ "key": key }))
        .await
        .map(drop)
}

fn clipboard_text(text: String) -> Result<String, String> {
    if text.len() > 1_000_000 || text.contains('\0') {
        return Err("UNAVAILABLE: invalid clipboard text".into());
    }
    Ok(text)
}

#[tauri::command]
async fn clipboard_read<R: Runtime>(app: AppHandle<R>) -> Result<String, String> {
    #[cfg(desktop)]
    let text = blocking(move || desktop_services::clipboard_read(&app)).await?;
    #[cfg(mobile)]
    let text = mobile(&app, "clipboardRead", json!({})).await?["text"]
        .as_str()
        .ok_or(UNAVAILABLE)?
        .to_owned();
    clipboard_text(text)
}

#[tauri::command]
async fn clipboard_write<R: Runtime>(
    app: AppHandle<R>,
    text: String,
    sensitive: Option<bool>,
) -> Result<(), String> {
    let text = clipboard_text(text)?;
    let sensitive = sensitive.unwrap_or(false);
    #[cfg(desktop)]
    return blocking(move || desktop_services::clipboard_write(app, text, sensitive)).await;
    #[cfg(mobile)]
    {
        let args = json!({ "text": text, "sensitive": sensitive });
        mobile(&app, "clipboardWrite", args).await.map(drop)
    }
}

#[tauri::command]
async fn export_backup<R: Runtime>(
    window: WebviewWindow<R>,
    contents: String,
    file_name: String,
) -> Result<(), String> {
    backup::validate(&contents)?;
    backup::validate_name(&file_name)?;
    #[cfg(desktop)]
    return blocking(move || desktop_services::export_backup(&window, &contents, &file_name)).await;
    #[cfg(mobile)]
    {
        let args = json!({ "contents": contents, "fileName": file_name });
        mobile(window.app_handle(), "exportBackup", args)
            .await
            .map(drop)
    }
}

#[tauri::command]
async fn import_backup<R: Runtime>(window: WebviewWindow<R>) -> Result<String, String> {
    #[cfg(desktop)]
    let contents = blocking(move || desktop_services::import_backup(&window)).await?;
    #[cfg(mobile)]
    let contents = mobile(window.app_handle(), "importBackup", json!({})).await?["contents"]
        .as_str()
        .ok_or(UNAVAILABLE)?
        .to_owned();
    backup::validate(&contents)?;
    Ok(contents)
}

#[cfg(desktop)]
#[tauri::command]
async fn pending_intents<R: Runtime>(app: AppHandle<R>) -> Result<Vec<String>, String> {
    app.state::<std::sync::Mutex<desktop_intents::DesktopIntents>>()
        .lock()
        .map(|mut mailbox| mailbox.take())
        .map_err(|_| UNAVAILABLE.into())
}

#[cfg(mobile)]
#[tauri::command]
async fn initial_intent<R: Runtime>(app: AppHandle<R>) -> Result<Option<String>, String> {
    match mobile(&app, "initialIntent", json!({})).await?.get("url") {
        Some(Value::String(url)) => Ok(Some(url.clone())),
        Some(Value::Null) => Ok(None),
        _ => Err(UNAVAILABLE.into()),
    }
}

#[cfg(mobile)]
#[tauri::command]
async fn share_text<R: Runtime>(
    app: AppHandle<R>,
    text: String,
    title: Option<String>,
) -> Result<(), String> {
    if text.len() > 64_000 || title.as_ref().is_some_and(|title| title.len() > 200) {
        return Err("UNAVAILABLE: invalid share content".into());
    }
    mobile(&app, "shareText", json!({ "text": text, "title": title }))
        .await
        .map(drop)
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn set_back_handler<R: Runtime>(app: AppHandle<R>, enabled: bool) -> Result<(), String> {
    mobile(&app, "setBackHandler", json!({ "enabled": enabled }))
        .await
        .map(drop)
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn background_status<R: Runtime>(app: AppHandle<R>) -> Result<Value, String> {
    mobile(&app, "backgroundStatus", json!({})).await
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn configure_background<R: Runtime>(
    app: AppHandle<R>,
    enabled: bool,
    next_expiry_ms: Option<i64>,
) -> Result<Value, String> {
    if next_expiry_ms.is_some_and(|value| value < 0) {
        return Err("UNAVAILABLE: invalid expiry".into());
    }
    let args = json!({ "enabled": enabled, "nextExpiryMs": next_expiry_ms });
    mobile(&app, "configureBackground", args).await
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn clear_background<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    mobile(&app, "clearBackground", json!({})).await.map(drop)
}

#[cfg(target_os = "ios")]
pub fn receive_intent<R: Runtime>(app: &AppHandle<R>, url: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _: Result<Value, _> = app
            .state::<Mobile<R>>()
            .0
            .run_mobile_plugin_async("receiveIntent", json!({ "url": url }))
            .await;
    });
}

#[cfg(desktop)]
pub fn seed_initial_intents<R: Runtime>(app: &AppHandle<R>, urls: Vec<String>) {
    if let Ok(mut mailbox) = app
        .state::<std::sync::Mutex<desktop_intents::DesktopIntents>>()
        .lock()
    {
        mailbox.seed_initial(urls);
    }
}

#[cfg(desktop)]
pub fn receive_intent<R: Runtime>(app: &AppHandle<R>, url: String) {
    let accepted = app
        .state::<std::sync::Mutex<desktop_intents::DesktopIntents>>()
        .lock()
        .map(|mut mailbox| mailbox.push(url))
        .unwrap_or(false);
    if accepted {
        let _ = app.emit_to("main", "wallet:intent", ());
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("wallet")
        .invoke_handler(tauri::generate_handler![
            secret_get,
            secret_set,
            secret_remove,
            clipboard_read,
            clipboard_write,
            export_backup,
            import_backup,
            #[cfg(desktop)]
            pending_intents,
            #[cfg(mobile)]
            initial_intent,
            #[cfg(mobile)]
            share_text,
            #[cfg(target_os = "android")]
            set_back_handler,
            #[cfg(target_os = "android")]
            background_status,
            #[cfg(target_os = "android")]
            configure_background,
            #[cfg(target_os = "android")]
            clear_background,
        ])
        .setup(|_app, _api| {
            #[cfg(desktop)]
            _app.manage(std::sync::Mutex::new(
                desktop_intents::DesktopIntents::default(),
            ));
            #[cfg(target_os = "android")]
            _app.manage(Mobile::<R>(
                _api.register_android_plugin("io.arkade.wallet", "WalletPlugin")?,
            ));
            #[cfg(target_os = "ios")]
            _app.manage(Mobile::<R>(_api.register_ios_plugin(init_plugin_wallet)?));
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_access_rejects_untrusted_origins() {
        for raw in [
            "https://wallet.arkade.money",
            "https://tauri.localhost.evil.test",
            "http://tauri.localhost:8080",
            "http://user@tauri.localhost",
            "http://:password@tauri.localhost",
            "file:///tmp/index.html",
            "http://localhost:3002",
            "http://127.0.0.1:3002",
        ] {
            assert!(!is_local_url(&tauri::Url::parse(raw).unwrap()), "{raw}");
        }
    }

    #[test]
    fn bundled_origins_are_allowed() {
        for raw in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/index.html",
        ] {
            assert!(is_local_url(&tauri::Url::parse(raw).unwrap()), "{raw}");
        }
    }

    #[test]
    fn clipboard_text_is_bounded_in_bytes_and_has_no_nul() {
        for text in ["", "bitcoin:public-request", &"a".repeat(1_000_000)] {
            assert_eq!(clipboard_text(text.into()).as_deref(), Ok(text));
        }
        for text in ["unsafe\0text", &"é".repeat(500_001)] {
            assert!(clipboard_text(text.into()).is_err());
        }
    }

    #[test]
    fn phone_errors_keep_their_code_and_hide_unknown_text() {
        let text = |value: &str| Some(value.to_owned());
        for (code, detail, expected) in [
            (text("BUSY"), text("picker open"), "BUSY: picker open"),
            (text("BUSY"), text("BUSY"), "BUSY"),
            (text("KEY_LOST"), None, "KEY_LOST"),
            (None, text("cannot parse arkade:..."), "UNAVAILABLE"),
            (text(""), text("detail"), "UNAVAILABLE"),
            (text("Not a code"), text("detail"), "UNAVAILABLE"),
        ] {
            assert_eq!(rejection(code, detail), expected);
        }
    }

    #[test]
    fn secret_namespace_is_closed() {
        assert!(allowed_key("encrypted_mnemonic").is_ok());
        assert!(allowed_key("encrypted_private_key").is_ok());
        for key in [
            "",
            "wallet",
            "../encrypted_mnemonic",
            "encrypted_mnemonic\0",
        ] {
            assert!(allowed_key(key).is_err());
        }
    }
}
