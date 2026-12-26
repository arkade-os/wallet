use std::{future::pending, mem::take, time::Duration};

use tokio::{
    sync::Notify,
    task::{spawn, yield_now, JoinHandle},
    time::{sleep, Instant},
};

use super::*;
use crate::{
    fake::{shared, Applet, Loss, Shared, Tap},
    transport::{Availability, Card, Reply},
};

const PIN: &str = "135790";
const MINUTE: Duration = Duration::from_secs(60);

/// A reader whose card can come late, be slow, get lost or hang.
#[derive(Default)]
struct Field {
    card: Mutex<Option<Shared>>,
    put_in: Notify,
    pace: Duration,
    loss: Mutex<Option<(usize, Loss)>>,
    hangs: Mutex<bool>,
    log: Mutex<Vec<String>>,
}

struct SlowTap {
    tap: Tap,
    field: Arc<Field>,
}

impl Card for SlowTap {
    async fn transmit(&mut self, command: Vec<u8>) -> Result<Reply, String> {
        sleep(self.field.pace).await;
        self.field.hang().await;
        self.tap.transmit(command).await
    }
}

impl Device for Arc<Field> {
    type Card = SlowTap;

    async fn available(&self) -> Availability {
        self.hang().await;
        Availability {
            transport: Some("nfc"),
            enabled: true,
        }
    }

    async fn connect(
        &self,
        message: &str,
        wait: Duration,
        _: &CancellationToken,
    ) -> Result<SlowTap, String> {
        self.note(format!("connect {message}"));
        self.hang().await;
        let card = async {
            loop {
                let put_in = self.put_in.notified();
                if let Some(card) = &*self.card.lock().unwrap() {
                    return card.clone();
                }
                put_in.await;
            }
        };
        let card = timeout(wait, card).await.map_err(|_| "ABSENT")?;
        let tap = match take(&mut *self.loss.lock().unwrap()) {
            Some((command, loss)) => Tap::lost_at(&card, command, loss),
            None => Tap::new(&card),
        };
        let field = self.clone();
        Ok(SlowTap { tap, field })
    }

    async fn show(&self, message: &str) {
        self.note(format!("show {message}"));
        self.hang().await;
    }

    async fn disconnect(&self, message: Option<&str>, success: bool) {
        self.note(format!("disconnect {} {success}", message.unwrap_or("-")));
        self.hang().await;
    }
}

impl Field {
    async fn hang(&self) {
        let hangs = *self.hangs.lock().unwrap();
        if hangs {
            pending::<()>().await;
        }
    }

    fn note(&self, line: String) {
        self.log.lock().unwrap().push(line);
    }

    fn log(&self) -> Vec<String> {
        take(&mut *self.log.lock().unwrap())
    }
}

fn ready() -> Shared {
    shared(
        Applet::new("a")
            .with_pin(PIN, "0123456789abcdef")
            .with_seed(&[1; 64]),
    )
}

fn sessions(card: Option<Shared>, pace: u64) -> Arc<Sessions<Arc<Field>>> {
    Arc::new(Sessions::new(Arc::new(Field {
        card: Mutex::new(card),
        pace: Duration::from_secs(pace),
        ..Field::default()
    })))
}

type Opening = JoinHandle<Result<Opened, String>>;

/// Starts an `open` and lets it run until it waits for something.
async fn open(sessions: &Arc<Sessions<Arc<Field>>>, id: &str) -> Opening {
    let (sessions, id) = (sessions.clone(), id.to_owned());
    let pin = Some(Zeroizing::new(PIN.to_owned()));
    let opening = spawn(async move { sessions.open(id, "Hold", MINUTE, None, pin, false).await });
    yield_now().await;
    opening
}

async fn sign(sessions: &Sessions<Arc<Field>>, id: &str) -> Result<(), String> {
    let signature = sessions.sign(id, Algorithm::Schnorr, &[2; 32], Some("1 of 2"));
    signature.await.map(drop)
}

fn absent() -> Result<(), String> {
    Err("ABSENT".into())
}

fn cancelled<T>() -> Result<T, String> {
    Err("USER_CANCELLED".into())
}

#[tokio::test(start_paused = true)]
async fn a_session_opens_signs_and_closes() {
    let sessions = sessions(Some(ready()), 0);
    open(&sessions, "a").await.await.unwrap().unwrap();
    sign(&sessions, "a").await.unwrap();
    assert_eq!(sign(&sessions, "b").await, absent());
    sessions.close("a", Some("Done"), true).await;
    assert_eq!(sign(&sessions, "a").await, cancelled());
    sessions.close("a", Some("Again"), false).await;
    sessions.close("unknown", None, false).await;
    let log = ["connect Hold", "show 1 of 2", "disconnect Done true"];
    assert_eq!(sessions.device.log(), log);
}

#[tokio::test(start_paused = true)]
async fn close_ends_an_open_that_still_waits() {
    let sessions = sessions(None, 0);
    let start = Instant::now();
    let opening = open(&sessions, "a").await;
    sessions.close("a", Some("Stopped"), false).await;
    assert_eq!(opening.await.unwrap(), cancelled());
    assert_eq!(start.elapsed(), Duration::ZERO);
    let log = ["connect Hold", "disconnect Stopped false"];
    assert_eq!(sessions.device.log(), log);
}

#[tokio::test(start_paused = true)]
async fn close_can_overtake_its_open() {
    let sessions = sessions(Some(ready()), 0);
    sessions.close("a", None, false).await;
    assert_eq!(open(&sessions, "a").await.await.unwrap(), cancelled());
    assert!(sessions.device.log().is_empty());
    assert!(open(&sessions, "b").await.await.unwrap().is_ok());
}

#[tokio::test(start_paused = true)]
async fn a_new_open_ends_the_session_before_it() {
    let sessions = sessions(None, 0);
    let first = open(&sessions, "a").await;
    let second = open(&sessions, "b").await;
    assert_eq!(first.await.unwrap(), cancelled());
    *sessions.device.card.lock().unwrap() = Some(ready());
    sessions.device.put_in.notify_waiters();
    second.await.unwrap().unwrap();
    let third = open(&sessions, "c").await;
    assert_eq!(sign(&sessions, "b").await, absent());
    third.await.unwrap().unwrap();
    sessions.close("b", None, false).await;
    sign(&sessions, "c").await.unwrap();
    let log = [
        "connect Hold",
        "disconnect - false",
        "connect Hold",
        "disconnect - false",
        "connect Hold",
        "show 1 of 2",
    ];
    assert_eq!(sessions.device.log(), log);
}

#[tokio::test(start_paused = true)]
async fn the_wait_ends_when_a_card_is_connected() {
    let late = sessions(None, 0);
    let start = Instant::now();
    let result = open(&late, "a").await.await.unwrap();
    assert_eq!(result.map(drop), absent());
    assert_eq!(start.elapsed(), MINUTE);

    // Each of the five commands takes 4 seconds, together more than the wait.
    let slow = sessions(Some(ready()), 4);
    let pin = Some(Zeroizing::new(PIN.to_owned()));
    let wait = Duration::from_secs(1);
    let result = slow.open("a".into(), "Hold", wait, None, pin, false);
    assert!(result.await.is_ok());
}

#[tokio::test(start_paused = true)]
async fn everything_ends_when_the_device_hangs() {
    let sessions = sessions(Some(ready()), 0);
    assert!(sessions.available().await.enabled);
    open(&sessions, "a").await.await.unwrap().unwrap();
    *sessions.device.hangs.lock().unwrap() = true;
    let start = Instant::now();
    let seconds = || start.elapsed().as_secs();
    // 3 seconds for the message and 10 for the signature.
    assert_eq!(sign(&sessions, "a").await, absent());
    assert_eq!(seconds(), 13);
    assert_eq!(sign(&sessions, "a").await, absent());
    assert_eq!(seconds(), 13);
    sessions.close("a", None, false).await;
    assert_eq!(seconds(), 16);
    sessions.close("a", None, false).await;
    assert_eq!(seconds(), 16);
    assert!(!sessions.available().await.enabled);
    assert_eq!(seconds(), 19);
    let result = open(&sessions, "b").await.await.unwrap();
    assert_eq!(result.map(drop), absent());
    assert_eq!(seconds(), 19 + 60 + 15);
}

#[tokio::test(start_paused = true)]
async fn close_ends_a_command_that_still_runs() {
    let sessions = sessions(Some(ready()), 2);
    open(&sessions, "a").await.await.unwrap().unwrap();
    let start = Instant::now();
    let (signature, ()) = tokio::join!(sign(&sessions, "a"), sessions.close("a", None, false));
    assert_eq!(signature, cancelled());
    assert_eq!(start.elapsed(), Duration::ZERO);
}

#[tokio::test(start_paused = true)]
async fn signatures_take_turns_and_wait_for_the_open() {
    let sessions = sessions(Some(ready()), 1);
    let opening = open(&sessions, "a").await;
    let start = Instant::now();
    let (first, second) = tokio::join!(sign(&sessions, "a"), sign(&sessions, "a"));
    assert_eq!((first, second), (Ok(()), Ok(())));
    assert_eq!(start.elapsed().as_secs(), 5 + 2);
    assert!(opening.await.unwrap().is_ok());
}

#[tokio::test(start_paused = true)]
async fn a_page_that_loads_ends_the_session() {
    let sessions = sessions(None, 0);
    let opening = open(&sessions, "a").await;
    let end = sessions.clone().abandon();
    assert_eq!(sign(&sessions, "a").await, cancelled());
    end.await;
    assert_eq!(opening.await.unwrap(), cancelled());
    let log = ["connect Hold", "disconnect - false"];
    assert_eq!(sessions.device.log(), log);
    sessions.clone().abandon().await;
    assert!(sessions.device.log().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_second_session_goes_on_with_a_setup() {
    let sessions = sessions(Some(shared(Applet::new("a"))), 0);
    *sessions.device.loss.lock().unwrap() = Some((4, Loss::AfterCommand));
    let setup = |id: &str| {
        let keys = NewKeys {
            pin: Zeroizing::new(PIN.into()),
            recovery_code: Zeroizing::new("0123456789abcdef".into()),
            seed: Zeroizing::new(vec![1; 64]),
            last_try: false,
        };
        sessions.setup(id.into(), "Hold", MINUTE, keys)
    };
    assert_eq!(setup("a").await.map(drop), absent());
    assert_eq!(sign(&sessions, "a").await, absent());
    setup("b").await.unwrap();
    sign(&sessions, "b").await.unwrap();
}
