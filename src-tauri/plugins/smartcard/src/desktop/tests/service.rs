//! The whole way through the real service. Its driver `vsmartcard-vpcd` gives it two readers without
//! hardware. Each of them takes its card from a TCP connection.

use std::{
    io::{Read, Write},
    net::{Shutdown, TcpStream},
    sync::atomic::{AtomicU32, Ordering},
};

use zeroize::Zeroizing;

use super::*;
use crate::session::Sessions;

struct Slot {
    connection: TcpStream,
    resets: Arc<AtomicU32>,
}

impl Slot {
    fn put_in(port: u16, content: Content) -> Self {
        let mut connection = TcpStream::connect(("127.0.0.1", port)).expect("pcscd with vpcd");
        let slot = Self {
            connection: connection.try_clone().unwrap(),
            resets: Arc::default(),
        };
        let resets = slot.resets.clone();
        std::thread::spawn(move || loop {
            let mut size = [0; 2];
            if connection.read_exact(&mut size).is_err() {
                return;
            }
            let mut command = vec![0; u16::from_be_bytes(size).into()];
            connection.read_exact(&mut command).unwrap();
            let reply = match (&command[..], &content) {
                // Power off and power on.
                ([0 | 1], _) => continue,
                ([2], content) => {
                    resets.fetch_add(1, Ordering::Relaxed);
                    if let Content::Ours(card) = content {
                        card.lock().unwrap().reset();
                    }
                    continue;
                }
                // The first bytes of a card that speaks T=1.
                ([4], _) => vec![0x3B, 0x80, 0x01, 0x81],
                (command, Content::Ours(card)) => card.lock().unwrap().transmit(command),
                _ => vec![0x6A, 0x82],
            };
            let size = (reply.len() as u16).to_be_bytes();
            connection.write_all(&[&size, &reply[..]].concat()).unwrap();
        });
        slot
    }

    fn resets(&self) -> u32 {
        self.resets.load(Ordering::Relaxed)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let _ = self.connection.shutdown(Shutdown::Both);
    }
}

#[tokio::test]
#[ignore = "needs pcscd with vsmartcard-vpcd, see README.md"]
async fn a_card_works_through_the_real_service() {
    // The app must start without pcsc-lite, so nothing may link it.
    let loaded = std::fs::read_to_string("/proc/self/maps").unwrap();
    assert!(!loaded.contains("libpcsclite"));

    const WAIT: Duration = Duration::from_secs(30);
    let pin = || Zeroizing::new("135790".to_owned());
    let foreign = Slot::put_in(0x8C7C, Content::Foreign);
    let ours = Slot::put_in(0x8C7B, ours());
    let sessions = Sessions::new(Desktop::default());
    assert!(sessions.device.available().await.enabled);

    let keys = NewKeys {
        pin: pin(),
        recovery_code: "0123456789abcdef".to_owned().into(),
        seed: vec![1; 64].into(),
        last_try: false,
    };
    let new = sessions.setup("a".into(), "", WAIT, keys).await.unwrap();
    for algorithm in [Algorithm::Schnorr, Algorithm::Ecdsa] {
        let signature = sessions.sign("a", algorithm, &[2; 32], None).await;
        assert!(signature.is_ok());
    }
    let resets = ours.resets();
    sessions.close("a", None, true).await;
    assert_eq!(ours.resets(), resets + 1);

    let locked = sessions.open("b".into(), "", WAIT, None, None, false);
    assert_eq!(locked.await, Err("LOCKED: 5".into()));
    sessions.close("b", None, false).await;

    let other = native::establish().unwrap();
    let readers = other.readers().unwrap();
    let hold = |reader: &CString| other.connect(reader, false).ok();
    let held: Vec<_> = readers.iter().filter_map(hold).collect();
    assert_eq!(held.len(), 2);
    let busy = sessions.open("c".into(), "", WAIT, None, Some(pin()), false);
    assert_eq!(busy.await, Err("BUSY".into()));
    for card in held {
        native::Native::disconnect(card, false);
    }

    let open = sessions.open("d".into(), "", WAIT, None, Some(pin()), false);
    let open = serde_json::to_value(open.await.unwrap()).unwrap();
    let new = serde_json::to_value(new).unwrap();
    assert_eq!(open["publicKey"], new["publicKey"]);
    drop(ours);
    let signature = sessions.sign("d", Algorithm::Schnorr, &[2; 32], None);
    assert_eq!(signature.await, Err("ABSENT".into()));
    assert_eq!(foreign.resets(), 0);
}
