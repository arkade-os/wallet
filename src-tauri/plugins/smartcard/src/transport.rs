use std::{future::Future, time::Duration};

use serde::Serialize;
use tokio_util::sync::CancellationToken;

pub const BAD_RESPONSE: &str = "BAD_RESPONSE";

pub struct Reply {
    pub data: Vec<u8>,
    pub status: u16,
}

impl Reply {
    /// A card sends its status word behind the data.
    pub fn parse(mut bytes: Vec<u8>) -> Result<Self, String> {
        let [.., high, low] = bytes[..] else {
            return Err(BAD_RESPONSE.into());
        };
        bytes.truncate(bytes.len() - 2);
        Ok(Self {
            data: bytes,
            status: u16::from_be_bytes([high, low]),
        })
    }
}

/// A rejection of Kotlin or Swift. One without a stable code can come from any library and may
/// repeat what was sent.
#[cfg(any(mobile, test))]
pub fn rejection(code: Option<String>, detail: Option<String>) -> String {
    let stable = |code: &String| {
        !code.is_empty() && code.bytes().all(|byte| matches!(byte, b'A'..=b'Z' | b'_'))
    };
    match (code.filter(stable), detail) {
        (Some(code), Some(detail)) if detail != code => format!("{code}: {detail}"),
        (Some(code), _) => code,
        (None, _) => "FAILED: unexpected answer of the phone".into(),
    }
}

/// One connected card whose application is selected. `ABSENT` when it is gone.
pub trait Card: Send {
    fn transmit(&mut self, command: Vec<u8>) -> impl Future<Output = Result<Reply, String>> + Send;
}

#[derive(Serialize)]
pub struct Availability {
    pub transport: Option<&'static str>,
    pub enabled: bool,
}

/// The readers of a computer or the NFC part of a phone.
pub trait Device: Send + Sync + 'static {
    type Card: Card + 'static;

    fn available(&self) -> impl Future<Output = Availability> + Send;

    /// Waits for a card at most as long as `wait`. A dropped call can go on in the background, so
    /// `ended` tells it to stop.
    fn connect(
        &self,
        message: &str,
        wait: Duration,
        ended: &CancellationToken,
    ) -> impl Future<Output = Result<Self::Card, String>> + Send;

    fn show(&self, message: &str) -> impl Future<Output = ()> + Send;

    /// Settles when the card is free again, also when nothing was connected.
    fn disconnect(&self, message: Option<&str>, success: bool) -> impl Future<Output = ()> + Send;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_phone_can_reject_only_with_a_stable_code() {
        let text = |value: &str| Some(value.to_owned());
        let unknown = "FAILED: unexpected answer of the phone";
        for (code, detail, expected) in [
            (
                text("FAILED"),
                text("no reader mode"),
                "FAILED: no reader mode",
            ),
            (text("ABSENT"), text("ABSENT"), "ABSENT"),
            (text("USER_CANCELLED"), None, "USER_CANCELLED"),
            (None, text("cannot parse b0820000"), unknown),
            (text(""), text("detail"), unknown),
            (text("Not a code"), text("detail"), unknown),
        ] {
            assert_eq!(rejection(code, detail), expected);
        }
    }

    #[test]
    fn a_reply_ends_with_its_status_word() {
        let reply = Reply::parse(vec![1, 2, 0x9C, 0x48]).unwrap();
        assert_eq!((reply.data, reply.status), (vec![1, 2], 0x9C48));
        assert!(Reply::parse(vec![0x90]).is_err());
    }
}
