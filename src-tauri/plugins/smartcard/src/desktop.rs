//! Cards in the readers of a computer, through PC/SC.

use std::{
    ffi::{CStr, CString},
    mem::take,
    sync::Arc,
    thread::sleep,
    time::{Duration, Instant},
};

use tauri::async_runtime::spawn_blocking;
use tokio::{
    sync::{Mutex, OwnedMutexGuard},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

use crate::{
    satochip::{is_nfc_off, APPLICATION},
    transport::{Availability, Card, Device, Reply, BAD_RESPONSE},
};

#[cfg_attr(target_os = "linux", path = "pcsc_lite.rs")]
#[cfg_attr(not(target_os = "linux"), path = "pcsc_system.rs")]
mod native;

const PAUSE: Duration = Duration::from_millis(200);
/// How long to wait for the service, and for other programs that look at a new card for a moment.
const LIMIT: Duration = Duration::from_secs(3);

#[derive(Debug, PartialEq)]
pub enum Fault {
    /// There is no library or no running service.
    Off,
    /// Another program holds the card.
    Taken,
    Other,
}

/// What this plugin needs from PC/SC. All of it blocks.
pub trait Pcsc: 'static {
    type Card: Send + 'static;

    fn readers(&self) -> Result<Vec<CString>, Fault>;
    fn has_card(&self, reader: &CStr) -> Result<bool, Fault>;
    fn connect(&self, reader: &CStr, exclusive: bool) -> Result<Self::Card, Fault>;
    fn transmit(card: &mut Self::Card, command: &[u8]) -> Result<Vec<u8>, Fault>;
    fn disconnect(card: Self::Card, reset: bool);
}

type Establish<P> = dyn Fn() -> Result<P, Fault> + Send + Sync;

pub struct Desktop<P: Pcsc = native::Native> {
    establish: Arc<Establish<P>>,
    /// Held as long as a card is searched or connected, also by a command that hangs in the driver.
    turn: Arc<Mutex<()>>,
}

impl Default for Desktop {
    fn default() -> Self {
        Self::new(native::establish)
    }
}

impl<P: Pcsc> Desktop<P> {
    fn new(establish: impl Fn() -> Result<P, Fault> + Send + Sync + 'static) -> Self {
        Self {
            establish: Arc::new(establish),
            turn: Arc::default(),
        }
    }
}

impl<P: Pcsc> Device for Desktop<P> {
    type Card = Held<P>;

    async fn available(&self) -> Availability {
        let establish = self.establish.clone();
        let established = spawn_blocking(move || establish().is_ok());
        Availability {
            transport: Some("smartcard"),
            enabled: matches!(timeout(LIMIT, established).await, Ok(Ok(true))),
        }
    }

    async fn connect(
        &self,
        _: &str,
        wait: Duration,
        ended: &CancellationToken,
    ) -> Result<Held<P>, String> {
        let deadline = Instant::now() + wait;
        let turn = timeout(wait, self.turn.clone().lock_owned()).await;
        let turn = turn.map_err(|_| "BUSY")?;
        let (establish, ended) = (self.establish.clone(), ended.clone());
        let search = move || {
            let pcsc = establish().map_err(|_| "DISABLED")?;
            let card = find(&pcsc, deadline, &ended)?;
            Ok(Held(Some((card, turn))))
        };
        spawn_blocking(search).await.unwrap_or_else(failed)
    }

    async fn show(&self, _: &str) {}

    async fn disconnect(&self, _: Option<&str>, _: bool) {
        drop(self.turn.lock().await);
    }
}

fn failed<T>(_: tauri::Error) -> Result<T, String> {
    Err("FAILED: the card reader stopped working".into())
}

/// The exclusive connection to our card. When it is dropped the card is reset, so it forgets the
/// PIN.
pub struct Held<P: Pcsc>(Option<(P::Card, OwnedMutexGuard<()>)>);

impl<P: Pcsc> Drop for Held<P> {
    fn drop(&mut self) {
        if let Some((card, turn)) = self.0.take() {
            spawn_blocking(move || {
                P::disconnect(card, true);
                drop(turn);
            });
        }
    }
}

impl<P: Pcsc> Card for Held<P> {
    async fn transmit(&mut self, command: Vec<u8>) -> Result<Reply, String> {
        let mut held = Self(self.0.take());
        let work = move || {
            let (card, _) = held.0.as_mut().ok_or("ABSENT")?;
            let reply = exchange::<P>(card, &command)?;
            Ok((held, reply))
        };
        let (held, reply) = spawn_blocking(work).await.unwrap_or_else(failed)?;
        *self = held;
        Ok(reply)
    }
}

/// With the older protocol T=0 a card hands out a long reply in parts.
fn exchange<P: Pcsc>(card: &mut P::Card, command: &[u8]) -> Result<Reply, String> {
    let mut command = command.to_vec();
    let mut data = Vec::new();
    for _ in 0..16 {
        let reply = P::transmit(card, &command).map_err(|_| "ABSENT")?;
        let reply = Reply::parse(reply)?;
        data.extend(reply.data);
        let [high, low] = reply.status.to_be_bytes();
        if high != 0x61 {
            let status = reply.status;
            return Ok(Reply { data, status });
        }
        command = vec![0, 0xC0, 0, 0, low];
    }
    Err(BAD_RESPONSE.into())
}

fn select<P: Pcsc>(card: &mut P::Card) -> Result<u16, String> {
    let size = APPLICATION.len() as u8;
    let command = [&[0, 0xA4, 4, 0, size], APPLICATION].concat();
    Ok(exchange::<P>(card, &command)?.status)
}

/// Looks into all readers until exactly one card has the application. Cards of others are asked
/// once, over a shared connection, and stay as they are.
fn find<P: Pcsc>(
    pcsc: &P,
    deadline: Instant,
    ended: &CancellationToken,
) -> Result<P::Card, String> {
    let mut foreign = Vec::new();
    let mut ours_taken_since = None;
    while !ended.is_cancelled() {
        let mut ours = Vec::new();
        let mut taken = false;
        let known = take(&mut foreign);
        for reader in pcsc.readers().map_err(|_| "DISABLED")? {
            if pcsc.has_card(&reader) != Ok(true) {
                continue;
            }
            if known.contains(&reader) {
                foreign.push(reader);
                continue;
            }
            match pcsc.connect(&reader, false) {
                Ok(mut card) => {
                    let status = select::<P>(&mut card);
                    P::disconnect(card, false);
                    match status {
                        Ok(0x9000) => ours.push(reader),
                        Ok(status) if is_nfc_off(status) => return Err("NFC_OFF".into()),
                        Ok(_) => foreign.push(reader),
                        Err(_) => {}
                    }
                }
                Err(fault) => taken |= fault == Fault::Taken,
            }
        }
        match &ours[..] {
            [] => ours_taken_since = None,
            [reader] => match pcsc.connect(reader, true) {
                Ok(mut card) => {
                    if select::<P>(&mut card) == Ok(0x9000) {
                        return Ok(card);
                    }
                    P::disconnect(card, true);
                }
                Err(Fault::Taken) => {
                    taken = true;
                    let since = ours_taken_since.get_or_insert_with(Instant::now);
                    if since.elapsed() >= LIMIT {
                        return Err("BUSY".into());
                    }
                }
                Err(_) => {}
            },
            _ => return Err("MULTIPLE".into()),
        }
        if Instant::now() >= deadline {
            // A card that another program holds could be of anybody, so it does not end the wait.
            return Err(if taken { "BUSY" } else { "ABSENT" }.into());
        }
        sleep(PAUSE);
    }
    Err("USER_CANCELLED".into())
}

#[cfg(test)]
mod tests;
