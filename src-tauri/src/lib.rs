#[cfg(desktop)]
use tauri::Manager;
use tauri::{webview::NewWindowResponse, Emitter, Url, WebviewUrl, WebviewWindowBuilder};
#[cfg(desktop)]
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;

fn is_web_page(url: &Url) -> bool {
    let this_device = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    url.scheme() == "https" || (url.scheme() == "http" && this_device)
}

/// Do not send the address or the system error back: links can carry payment data.
fn open_external<R: tauri::Runtime>(app: &tauri::AppHandle<R>, url: &Url) {
    if !is_web_page(url) {
        let _ = app.emit_to("main", "wallet:link-error", ());
        return;
    }
    let (app, url) = (app.clone(), url.to_string());
    tauri::async_runtime::spawn_blocking(move || {
        if app.opener().open_url(url, None::<&str>).is_err() {
            let _ = app.emit_to("main", "wallet:link-error", ());
        }
    });
}

fn context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_clipboard_manager::init());
    #[cfg(not(target_os = "ios"))]
    let builder = builder.plugin(tauri_plugin_notification::init());
    builder
        // The click handler would cancel target="_blank" links and call a command that no
        // capability grants. The window hooks below open these links.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_wallet::init())
        .plugin(tauri_plugin_wallet_sql::init())
        .setup(|app| {
            #[cfg(desktop)]
            {
                let intent_app = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        tauri_plugin_wallet::receive_intent(&intent_app, url.to_string());
                    }
                });
                if let Some(urls) = app.deep_link().get_current()? {
                    tauri_plugin_wallet::seed_initial_intents(
                        app.handle(),
                        urls.into_iter().map(|url| url.to_string()).collect(),
                    );
                }
            }
            #[cfg(any(target_os = "android", target_os = "ios"))]
            {
                app.handle().plugin(tauri_plugin_barcode_scanner::init())?;
            }
            let platform = if cfg!(target_os = "android") {
                "android"
            } else if cfg!(target_os = "ios") {
                "ios"
            } else {
                "desktop"
            };
            let navigation_app = app.handle().clone();
            let new_window_app = app.handle().clone();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Arkade")
                .inner_size(440.0, 850.0)
                .min_inner_size(360.0, 640.0)
                .initialization_script(include_str!("init.js").replace("__PLATFORM__", platform))
                .on_navigation(move |url| {
                    let local = tauri_plugin_wallet::is_local_url(url);
                    if !local {
                        open_external(&navigation_app, url);
                    }
                    local
                })
                .on_new_window(move |url, _| {
                    open_external(&new_window_app, &url);
                    NewWindowResponse::Deny
                })
                .build()?;
            Ok(())
        })
        .build(context())
        .expect("Unable to start Arkade native host")
        .run(|_app, _event| {
            #[cfg(target_os = "ios")]
            if let tauri::RunEvent::Opened { urls } = _event {
                for url in urls {
                    tauri_plugin_wallet::receive_intent(_app, url.to_string());
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const BUNDLED: &str = if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };

    fn call(
        label: &str,
        url: &str,
        command: &str,
        body: serde_json::Value,
    ) -> Result<(), serde_json::Value> {
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_wallet::init())
            .build(context())
            .unwrap();
        let window = WebviewWindowBuilder::new(&app, label, WebviewUrl::default())
            .build()
            .unwrap();
        let request = tauri::webview::InvokeRequest {
            cmd: format!("plugin:wallet|{command}"),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: url.parse().unwrap(),
            body: body.into(),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.into(),
        };
        tauri::test::get_ipc_response(&window, request).map(drop)
    }

    #[test]
    fn only_web_pages_leave_the_app() {
        let web = |raw: &str| is_web_page(&Url::parse(raw).unwrap());
        for raw in [
            "https://mempool.space/tx/00",
            "http://localhost:7080/tx/00",
            "http://127.0.0.1:7080",
            "http://[::1]:7080",
        ] {
            assert!(web(raw), "{raw}");
        }
        for raw in [
            "http://mempool.space",
            "http://localhost.example",
            "tauri://localhost",
            "bitcoin:bc1ptest",
            "data:text/html,test",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            assert!(!web(raw), "{raw}");
        }
    }

    #[test]
    fn only_the_bundled_page_in_the_main_window_may_call_commands() {
        let call = |label, url| call(label, url, "pending_intents", json!({}));
        assert!(call("main", BUNDLED).is_ok());
        for (label, url) in [("main", "https://example.com"), ("other", BUNDLED)] {
            let error = call(label, url).unwrap_err().to_string();
            assert!(error.contains("not allowed"), "{error}");
        }
    }

    #[test]
    fn a_plaintext_backup_is_refused_before_the_file_dialog() {
        let body = json!({ "contents": r#"{"mnemonic":"plaintext"}"#, "fileName": "wallet.json" });
        assert_eq!(
            call("main", BUNDLED, "export_backup", body),
            Err(json!("INVALID_FILE"))
        );
    }
}
