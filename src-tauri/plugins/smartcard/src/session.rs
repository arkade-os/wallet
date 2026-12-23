//! One card session at a time. The page makes the id of a session, so it can also end one whose
//! `open` still waits for a card.

use std::{
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::{sync::OnceCell, time::timeout};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use crate::{
    satochip::{self, Algorithm, Memory, NewKeys, Opened, Satochip},
    transport::{Availability, Device},
};

/// For everything that needs no card. A device that hangs must not hold up the page.
const DEVICE_LIMIT: Duration = Duration::from_secs(3);
/// A device may still connect to a card that it found at the end of the wait.
const CONNECT_LIMIT: Duration = Duration::from_secs(15);

struct Session<C> {
    id: String,
    ended: CancellationToken,
    closed: OnceCell<()>,
    /// Locked while a command works with the card.
    card: tokio::sync::Mutex<Option<Satochip<C>>>,
}

struct State<C> {
    current: Option<Arc<Session<C>>>,
    /// Commands of the page can overtake each other, so a `close` can come before its `open`.
    closed_early: Option<String>,
}

impl<C> State<C> {
    fn find(&self, id: &str) -> Option<Arc<Session<C>>> {
        self.current.clone().filter(|session| session.id == id)
    }
}

pub struct Sessions<D: Device> {
    device: D,
    state: Mutex<State<D::Card>>,
    memory: Memory,
}

impl<D: Device> Sessions<D> {
    pub fn new(device: D) -> Self {
        let state = State {
            current: None,
            closed_early: None,
        };
        Self {
            device,
            state: Mutex::new(state),
            memory: Memory::default(),
        }
    }

    pub async fn available(&self) -> Availability {
        let available = timeout(DEVICE_LIMIT, self.device.available()).await;
        available.unwrap_or(Availability {
            transport: None,
            enabled: false,
        })
    }

    pub async fn open(
        &self,
        id: String,
        message: &str,
        wait: Duration,
        expected_identity: Option<[u8; 32]>,
        pin: Option<Zeroizing<String>>,
        last_try: bool,
    ) -> Result<Opened, String> {
        self.begin(id, message, wait, |card| {
            satochip::open(card, expected_identity, pin, last_try)
        })
        .await
    }

    pub async fn setup(
        &self,
        id: String,
        message: &str,
        wait: Duration,
        keys: NewKeys,
    ) -> Result<Opened, String> {
        self.begin(id, message, wait, |card| {
            satochip::setup(card, keys, &self.memory)
        })
        .await
    }

    async fn begin<W>(
        &self,
        id: String,
        message: &str,
        wait: Duration,
        work: impl FnOnce(D::Card) -> W,
    ) -> Result<Opened, String>
    where
        W: Future<Output = Result<(Satochip<D::Card>, Opened), String>>,
    {
        let session = Arc::new(Session {
            id,
            ended: CancellationToken::new(),
            closed: OnceCell::new(),
            card: tokio::sync::Mutex::new(None),
        });
        let mut card = session.card.lock().await;
        let old = {
            let mut state = self.state.lock().unwrap();
            if state.closed_early.as_ref() == Some(&session.id) {
                session.ended.cancel();
            }
            state.current.replace(session.clone())
        };
        if let Some(old) = old {
            self.end(&old, None, false).await;
        }
        let opening = async {
            let connecting = self.device.connect(message, wait, &session.ended);
            let connected = timeout(wait + CONNECT_LIMIT, connecting).await;
            work(connected.map_err(|_| "ABSENT")??).await
        };
        let opening = session.ended.run_until_cancelled(opening).await;
        let (satochip, opened) = opening.ok_or("USER_CANCELLED")??;
        *card = Some(satochip);
        Ok(opened)
    }

    pub async fn sign(
        &self,
        id: &str,
        algorithm: Algorithm,
        digest: &[u8; 32],
        message: Option<&str>,
    ) -> Result<[u8; 64], String> {
        let session = self.state.lock().unwrap().find(id).ok_or("ABSENT")?;
        let signing = async {
            let mut card = session.card.lock().await;
            let satochip = card.as_mut().ok_or("ABSENT")?;
            if let Some(message) = message {
                let _ = timeout(DEVICE_LIMIT, self.device.show(message)).await;
            }
            let signature = satochip.sign(algorithm, digest).await;
            if signature.is_err() {
                *card = None;
            }
            signature
        };
        let signing = session.ended.run_until_cancelled(signing).await;
        signing.ok_or("USER_CANCELLED")?
    }

    pub async fn close(&self, id: &str, message: Option<&str>, success: bool) {
        let session = {
            let mut state = self.state.lock().unwrap();
            let session = state.find(id);
            if session.is_none() {
                state.closed_early = Some(id.to_owned());
            }
            session
        };
        if let Some(session) = session {
            self.end(&session, message, success).await;
        }
    }

    /// Ends the session of a page that is gone. It is cancelled when this function returns, the
    /// rest happens in the future.
    pub fn abandon(self: Arc<Self>) -> impl Future<Output = ()> + Send {
        let session = self.state.lock().unwrap().current.clone();
        if let Some(session) = &session {
            session.ended.cancel();
        }
        async move {
            if let Some(session) = session {
                self.end(&session, None, false).await;
            }
        }
    }

    /// Everybody who ends a session waits for the same end.
    async fn end(&self, session: &Session<D::Card>, message: Option<&str>, success: bool) {
        session.ended.cancel();
        let end = || async {
            let release = async {
                drop(session.card.lock().await.take());
                self.device.disconnect(message, success).await;
            };
            let _ = timeout(DEVICE_LIMIT, release).await;
        };
        session.closed.get_or_init(end).await;
    }
}

#[cfg(test)]
mod tests;
