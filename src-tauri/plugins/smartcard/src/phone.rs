//! Cards at the antenna of a phone. Kotlin and Swift only connect and move bytes, README.md has the
//! table of their methods.

use std::time::Duration;

use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use tauri::{
    plugin::{
        mobile::PluginInvokeError::{self, InvokeRejected},
        PluginApi, PluginHandle,
    },
    Runtime,
};
use tokio_util::sync::CancellationToken;

use crate::{
    satochip::{has_application, APPLICATION},
    transport::{rejection, Availability, Card, Device, Reply, BAD_RESPONSE},
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_smartcard);

#[derive(Deserialize)]
struct NfcStatus {
    supported: bool,
    enabled: bool,
}

#[derive(Deserialize)]
struct Answer {
    reply: String,
}

/// The phone, and also the one card that is connected to it.
pub struct Phone<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> Phone<R> {
    pub fn register<C: DeserializeOwned>(api: &PluginApi<R, C>) -> Result<Self, PluginInvokeError> {
        #[cfg(target_os = "android")]
        let handle = api.register_android_plugin("io.arkade.smartcard", "SmartcardPlugin")?;
        #[cfg(target_os = "ios")]
        let handle = api.register_ios_plugin(init_plugin_smartcard)?;
        Ok(Self(handle))
    }

    /// Waits without blocking a thread, because a card can take a minute to come.
    async fn call<T: DeserializeOwned>(&self, method: &str, args: Value) -> Result<T, String> {
        let answer = self.0.run_mobile_plugin_async(method, args).await;
        answer.map_err(|error| match error {
            InvokeRejected(answer) => rejection(answer.code, answer.message),
            _ => rejection(None, None),
        })
    }

    async fn exchange(&self, method: &str, args: Value) -> Result<Reply, String> {
        let answer: Answer = self.call(method, args).await?;
        Reply::parse(hex::decode(answer.reply).map_err(|_| BAD_RESPONSE)?)
    }
}

impl<R: Runtime> Device for Phone<R> {
    type Card = Self;

    async fn available(&self) -> Availability {
        let status = self.call("nfcStatus", json!({})).await;
        let status = status.unwrap_or(NfcStatus {
            supported: false,
            enabled: false,
        });
        Availability {
            transport: status.supported.then_some("nfc"),
            enabled: status.supported && status.enabled,
        }
    }

    async fn connect(
        &self,
        message: &str,
        wait: Duration,
        _: &CancellationToken,
    ) -> Result<Self, String> {
        let args = json!({
            "application": hex::encode(APPLICATION),
            "message": message,
            "timeoutMs": wait.as_millis() as u64,
        });
        let reply = self.exchange("connect", args).await?;
        if !has_application(reply.status)? {
            return Err("ABSENT".into());
        }
        Ok(Self(self.0.clone()))
    }

    async fn show(&self, message: &str) {
        let args = json!({ "message": message });
        let _: Result<Value, _> = self.call("show", args).await;
    }

    async fn disconnect(&self, message: Option<&str>, success: bool) {
        let args = json!({ "message": message, "success": success });
        let _: Result<Value, _> = self.call("disconnect", args).await;
    }
}

impl<R: Runtime> Card for Phone<R> {
    async fn transmit(&mut self, command: Vec<u8>) -> Result<Reply, String> {
        let args = json!({ "command": hex::encode(command) });
        self.exchange("transmit", args).await
    }
}
