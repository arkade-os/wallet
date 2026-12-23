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
