use std::{collections::VecDeque, mem::take, sync::mpsc};

use super::*;
use crate::{
    fake::{shared, Applet, Shared, SELECT},
    satochip::{open, setup, Algorithm, Memory, NewKeys},
};

#[derive(Clone)]
enum Content {
    Nothing,
    Foreign,
    Ours(Shared),
}

/// How another program holds a card.
#[derive(Clone, Copy, PartialEq)]
enum Holder {
    Nobody,
    Shared,
    Exclusive,
}

struct Reader {
    name: &'static str,
    content: Content,
    holder: Holder,
}

#[derive(Default)]
struct State {
    off: bool,
    readers: Vec<Reader>,
    log: Vec<String>,
    /// Holds up the next command until something is sent.
    gate: Option<mpsc::Receiver<()>>,
    /// So many commands still fail, as when a card is just being put in.
    faults: u32,
}

#[derive(Clone, Default)]
struct Shelf(Arc<std::sync::Mutex<State>>);

struct Connection {
    shelf: Shelf,
    name: &'static str,
    content: Content,
}

impl Shelf {
    fn with(contents: &[(&'static str, Content)]) -> Self {
        let shelf = Self::default();
        for (name, content) in contents {
            shelf.0.lock().unwrap().readers.push(Reader {
                name,
                content: content.clone(),
                holder: Holder::Nobody,
            });
        }
        shelf
    }

    fn reader(&self, index: usize, change: impl FnOnce(&mut Reader)) {
        change(&mut self.0.lock().unwrap().readers[index]);
    }

    fn log(&self) -> String {
        take(&mut self.0.lock().unwrap().log).join(", ")
    }

    fn find(&self, wait: Duration) -> Result<Connection, String> {
        find(self, Instant::now() + wait, &CancellationToken::new())
    }

    fn desktop(&self) -> Desktop<Shelf> {
        let shelf = self.clone();
        Desktop::new(move || match shelf.0.lock().unwrap().off {
            true => Err(Fault::Off),
            false => Ok(shelf.clone()),
        })
    }
}

impl Pcsc for Shelf {
    type Card = Connection;

    fn readers(&self) -> Result<Vec<CString>, Fault> {
        let state = self.0.lock().unwrap();
        if state.off {
            return Err(Fault::Off);
        }
        let name = |reader: &Reader| CString::new(reader.name).unwrap();
        Ok(state.readers.iter().map(name).collect())
    }

    fn has_card(&self, name: &CStr) -> Result<bool, Fault> {
        let state = self.0.lock().unwrap();
        let mut readers = state.readers.iter();
        let reader = readers.find(|reader| reader.name.as_bytes() == name.to_bytes());
        let reader = reader.ok_or(Fault::Other)?;
        Ok(!matches!(reader.content, Content::Nothing))
    }

    fn connect(&self, name: &CStr, exclusive: bool) -> Result<Connection, Fault> {
        let mut state = self.0.lock().unwrap();
        let State { readers, log, .. } = &mut *state;
        let mut readers = readers.iter();
        let reader = readers.find(|reader| reader.name.as_bytes() == name.to_bytes());
        let reader = reader.ok_or(Fault::Other)?;
        let action = if exclusive { "take" } else { "ask" };
        log.push(format!("{action} {}", reader.name));
        if reader.holder == Holder::Exclusive || (exclusive && reader.holder == Holder::Shared) {
            return Err(Fault::Taken);
        }
        // Another program may have used the card in between.
        if let (Content::Ours(applet), true) = (&reader.content, exclusive) {
            applet.lock().unwrap().reset();
        }
        Ok(Connection {
            shelf: self.clone(),
            name: reader.name,
            content: reader.content.clone(),
        })
    }

    fn transmit(card: &mut Connection, command: &[u8]) -> Result<Vec<u8>, Fault> {
        let gate = card.shelf.0.lock().unwrap().gate.take();
        if let Some(gate) = gate {
            gate.recv().unwrap();
        }
        let faults = &mut card.shelf.0.lock().unwrap().faults;
        if *faults > 0 {
            *faults -= 1;
            return Err(Fault::Other);
        }
        match &card.content {
            Content::Nothing => Err(Fault::Other),
            Content::Foreign => Ok(vec![0x6A, 0x82]),
            Content::Ours(applet) => Ok(applet.lock().unwrap().transmit(command)),
        }
    }

    fn disconnect(card: Connection, reset: bool) {
        if let (Content::Ours(applet), true) = (&card.content, reset) {
            applet.lock().unwrap().reset();
        }
        let action = if reset { "reset" } else { "leave" };
        let mut state = card.shelf.0.lock().unwrap();
        state.log.push(format!("{action} {}", card.name));
    }
}

fn ours() -> Content {
    Content::Ours(shared(Applet::new("a")))
}

fn error(result: Result<Connection, String>) -> String {
    result.err().expect("an error")
}

#[cfg(target_os = "linux")]
mod service;

const NOW: Duration = Duration::ZERO;
const SECOND: Duration = Duration::from_secs(1);

#[test]
fn only_our_card_is_taken_and_others_stay_as_they_are() {
    let shelf = Shelf::with(&[
        ("a", Content::Foreign),
        ("b", ours()),
        ("c", Content::Nothing),
    ]);
    assert_eq!(shelf.find(NOW).unwrap().name, "b");
    assert_eq!(shelf.log(), "ask a, leave a, ask b, leave b, take b");

    // A card that another program holds is no reason to refuse the free one.
    shelf.reader(0, |reader| reader.holder = Holder::Exclusive);
    assert_eq!(shelf.find(NOW).unwrap().name, "b");
    shelf.reader(2, |reader| reader.content = ours());
    assert_eq!(error(shelf.find(NOW)), "MULTIPLE");
}

#[test]
fn a_held_card_is_busy() {
    let shelf = Shelf::with(&[("a", Content::Foreign)]);
    shelf.reader(0, |reader| reader.holder = Holder::Exclusive);
    assert_eq!(error(shelf.find(NOW)), "BUSY");

    // Here it is known that the card is ours, so there is nothing to wait for.
    let shelf = Shelf::with(&[("a", ours())]);
    shelf.reader(0, |reader| reader.holder = Holder::Shared);
    let start = Instant::now();
    assert_eq!(error(shelf.find(60 * SECOND)), "BUSY");
    assert!(start.elapsed() < 10 * SECOND);
}

#[test]
fn the_time_of_a_held_card_starts_again_when_it_is_put_in_again() {
    let shelf = Shelf::with(&[("a", ours())]);
    shelf.reader(0, |reader| reader.holder = Holder::Shared);
    let other = shelf.clone();
    let user = std::thread::spawn(move || {
        sleep(SECOND);
        other.reader(0, |reader| reader.content = Content::Nothing);
        sleep(3 * SECOND);
        other.reader(0, |reader| reader.content = ours());
        sleep(SECOND);
        other.reader(0, |reader| reader.holder = Holder::Nobody);
    });
    assert!(shelf.find(60 * SECOND).is_ok());
    user.join().unwrap();
}

#[test]
fn a_card_that_fails_at_first_is_asked_again() {
    let shelf = Shelf::with(&[("a", ours())]);
    shelf.0.lock().unwrap().faults = 1;
    assert!(shelf.find(60 * SECOND).is_ok());
}

#[test]
fn a_card_can_come_late_and_others_are_asked_once() {
    let shelf = Shelf::with(&[("a", Content::Foreign), ("b", Content::Nothing)]);
    assert_eq!(error(shelf.find(SECOND)), "ABSENT");
    assert_eq!(shelf.log(), "ask a, leave a");

    let other = shelf.clone();
    let late = std::thread::spawn(move || {
        sleep(SECOND);
        other.reader(0, |reader| reader.content = Content::Nothing);
        sleep(SECOND);
        other.reader(0, |reader| reader.content = ours());
    });
    assert_eq!(shelf.find(60 * SECOND).unwrap().name, "a");
    assert_eq!(shelf.log(), "ask a, leave a, ask a, leave a, take a");
    late.join().unwrap();
}

#[test]
fn a_card_without_nfc_says_so() {
    let mut card = Applet::new("a");
    (card.contactless, card.policies[0]) = (true, 1);
    let shelf = Shelf::with(&[("a", Content::Ours(shared(card)))]);
    assert_eq!(error(shelf.find(60 * SECOND)), "NFC_OFF");
}

#[tokio::test]
async fn nothing_works_without_the_service() {
    let shelf = Shelf::with(&[("a", ours())]);
    let desktop = shelf.desktop();
    assert!(desktop.available().await.enabled);
    shelf.0.lock().unwrap().off = true;
    assert!(!desktop.available().await.enabled);
    let result = desktop.connect("", SECOND, &CancellationToken::new()).await;
    assert_eq!(result.map(drop), Err("DISABLED".into()));
    assert_eq!(error(shelf.find(SECOND)), "DISABLED");
}

#[tokio::test]
async fn a_search_that_was_ended_stops_and_frees_the_readers() {
    let desktop = Shelf::with(&[]).desktop();
    let ended = CancellationToken::new();
    let search = desktop.connect("", 60 * SECOND, &ended);
    assert!(timeout(SECOND / 10, search).await.is_err());
    ended.cancel();
    timeout(10 * SECOND, desktop.disconnect(None, false))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_card_is_set_up_and_opened_through_a_reader() {
    let shelf = Shelf::with(&[("a", ours())]);
    let desktop = shelf.desktop();
    let ended = CancellationToken::new();
    let card = desktop.connect("", SECOND, &ended).await.unwrap();
    let keys = NewKeys {
        pin: "135790".to_owned().into(),
        recovery_code: "0123456789abcdef".to_owned().into(),
        seed: vec![1; 64].into(),
        last_try: false,
    };
    let (mut card, _) = setup(card, keys, &Memory::default()).await.unwrap();
    card.sign(Algorithm::Ecdsa, &[2; 32]).await.unwrap();
    drop(card);
    desktop.disconnect(None, true).await;
    assert_eq!(shelf.log(), "ask a, leave a, take a, reset a");

    let card = desktop.connect("", SECOND, &ended).await.unwrap();
    let pin = Some("135790".to_owned().into());
    let (mut card, _) = open(card, None, pin, false).await.unwrap();
    shelf.reader(0, |reader| reader.content = Content::Nothing);
    card.sign(Algorithm::Ecdsa, &[2; 32]).await.unwrap();
}

#[tokio::test]
async fn the_next_session_waits_for_a_command_that_hangs() {
    let shelf = Shelf::with(&[("a", ours())]);
    let desktop = shelf.desktop();
    let ended = CancellationToken::new();
    let mut card = desktop.connect("", SECOND, &ended).await.unwrap();
    let (open_gate, gate) = mpsc::channel();
    shelf.0.lock().unwrap().gate = Some(gate);
    let command = card.transmit(vec![0xB0, 0x3C, 0, 0, 0]);
    assert!(timeout(SECOND / 10, command).await.is_err());
    drop(card);
    shelf.log();

    let result = desktop.connect("", SECOND / 10, &ended).await;
    assert_eq!(result.map(drop), Err("BUSY".into()));
    let free = timeout(SECOND / 10, desktop.disconnect(None, false)).await;
    assert!(free.is_err());
    assert_eq!(shelf.log(), "");
    open_gate.send(()).unwrap();
    desktop.disconnect(None, false).await;
    assert_eq!(shelf.log(), "reset a");
    desktop.connect("", SECOND, &ended).await.unwrap();
}

struct Script;

impl Pcsc for Script {
    /// The replies to come and the commands that were sent.
    type Card = (VecDeque<Vec<u8>>, Vec<Vec<u8>>);

    fn readers(&self) -> Result<Vec<CString>, Fault> {
        unreachable!()
    }
    fn has_card(&self, _: &CStr) -> Result<bool, Fault> {
        unreachable!()
    }
    fn connect(&self, _: &CStr, _: bool) -> Result<Self::Card, Fault> {
        unreachable!()
    }
    fn transmit(card: &mut Self::Card, command: &[u8]) -> Result<Vec<u8>, Fault> {
        card.1.push(command.to_vec());
        card.0.pop_front().ok_or(Fault::Other)
    }
    fn disconnect(_: Self::Card, _: bool) {}
}

#[test]
fn a_reply_in_parts_is_joined_and_no_command_is_sent_twice() {
    let run = |replies: Vec<Vec<u8>>| {
        let mut card = (replies.into(), Vec::new());
        let reply = exchange::<Script>(&mut card, SELECT);
        (reply.map(|reply| (reply.data, reply.status)), card.1)
    };
    let more = |size| vec![0, 0xC0, 0, 0, size];
    let (reply, sent) = run(vec![
        vec![0x61, 3],
        vec![1, 2, 3, 0x61, 1],
        vec![4, 0x90, 0],
    ]);
    assert_eq!(reply, Ok((vec![1, 2, 3, 4], 0x9000)));
    assert_eq!(sent, [SELECT.to_vec(), more(3), more(1)]);

    let (reply, sent) = run(vec![vec![0x6C, 18], vec![0x90, 0]]);
    assert_eq!(reply, Ok((vec![], 0x6C12)));
    assert_eq!(sent, [SELECT]);

    let (reply, _) = run(vec![vec![0x61, 0]; 100]);
    assert_eq!(reply, Err(BAD_RESPONSE.into()));
    assert_eq!(run(vec![vec![0x90]]).0, Err(BAD_RESPONSE.into()));
    assert_eq!(run(vec![]).0, Err("ABSENT".into()));
}
