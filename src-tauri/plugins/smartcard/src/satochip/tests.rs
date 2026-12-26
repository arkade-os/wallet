use std::{future::pending, mem::take};

use k256::ecdsa::SigningKey;

use super::*;
use crate::{
    fake::{hash, shared, Applet, Edit, Loss, Shared, Tap},
    transport::Reply,
};

const PIN: &str = "135790";
const CODE: &str = "0123456789abcdef";
/// Made with @scure/bip32, the library of the wallet, from the seed 00 01 .. 3f.
const KEY: &str = "02a4b70d13d6d48919c40a0c0ddac146b18ba1dde08bd1af2224060040c6189282";
const OPENING: [u8; 5] = [STATUS, OPEN_CHANNEL, VERIFY_PIN, DERIVE_KEY, COPY_KEY];

fn seed() -> Zeroizing<Vec<u8>> {
    Zeroizing::new((0..64).collect())
}

fn new_keys() -> NewKeys {
    NewKeys {
        pin: Zeroizing::new(PIN.into()),
        recovery_code: Zeroizing::new(CODE.into()),
        seed: seed(),
        last_try: false,
    }
}

fn empty() -> Applet {
    Applet::new("a")
}

fn ready() -> Applet {
    empty().with_pin(PIN, CODE).with_seed(&seed())
}

fn changed(change: impl FnOnce(&mut Applet)) -> Applet {
    let mut applet = ready();
    change(&mut applet);
    applet
}

async fn open_tap(tap: Tap) -> Result<(Satochip<Tap>, Opened), String> {
    open(tap, None, Some(Zeroizing::new(PIN.into())), false).await
}

fn error<T>(result: Result<T, String>) -> String {
    result.err().expect("an error")
}

fn seen(card: &Shared) -> Vec<u8> {
    card.lock().unwrap().seen.clone()
}

#[test]
fn the_channel_is_the_one_of_the_vendors_client() {
    let vendor: HashMap<String, serde_json::Value> =
        serde_json::from_str(include_str!("vendor.json")).unwrap();
    let field = |name: &str| hex::decode(vendor[name].as_str().unwrap()).unwrap();
    let mut keys = ChannelKeys::new(&field("sharedX"));
    assert_eq!(keys.cipher.to_vec(), field("aesKey"));
    assert_eq!(keys.mac.to_vec(), field("macKey"));

    let random: [u8; 12] = field("ivPrefix").try_into().unwrap();
    let mut sealed = |command: Vec<u8>| apdu(SECURED, 0, 0, &keys.seal(&command, random));
    let pin = vendor["pin"].as_str().unwrap().as_bytes();
    assert_eq!(sealed(apdu(VERIFY_PIN, 0, 0, pin)), field("verifyPin"));
    let path = PATH_INDEXES.map(u32::to_be_bytes).concat();
    let derive = sealed(apdu(DERIVE_KEY, 5, 0x40, &path));
    assert_eq!(derive, field("derive"));

    // The vendor made this reply for the first command.
    keys.counter = 3;
    let reply = keys.unseal(&field("encryptedResponse")).unwrap();
    assert_eq!(*reply, field("decryptedResponse"));

    // The vendor's client reads the exchange without the last field, which version 0.16 added.
    let identity = SigningKey::from_slice(&[vec![0; 31], vec![4]].concat()).unwrap();
    let last = [&[0, 32][..], &x(identity.verifying_key())].concat();
    let (card, identity) = read_exchange(&[field("initProof"), last].concat()).unwrap();
    let public = |key: &VerifyingKey| key.to_sec1_point(false).as_bytes().to_vec();
    assert_eq!(public(&card), field("parsedInitPublic"));
    let key = read_key(&reply, &identity).unwrap();
    assert_eq!(public(&key), field("parsedDerivedPublic"));
}

#[test]
fn a_refused_selection_is_not_a_foreign_card() {
    let refused = || Err("NFC_OFF".to_owned());
    for (status, expected) in [
        (0x9000, Ok(true)),
        (0x6A82, Ok(false)),
        (0x9C48, refused()),
        (0x6999, refused()),
    ] {
        assert_eq!(has_application(status), expected);
    }
}

#[tokio::test]
async fn an_open_card_signs_in_both_ways() {
    let card = shared(ready());
    let (mut satochip, opened) = open_tap(Tap::new(&card)).await.unwrap();
    let identity = hex::encode(card.lock().unwrap().identity());
    assert_eq!(
        serde_json::to_value(opened).unwrap(),
        serde_json::json!({ "publicKey": KEY, "identity": identity, "version": "0.16-0.1" })
    );
    let key = VerifyingKey::from_sec1_bytes(&hex::decode(KEY).unwrap()).unwrap();
    // Two of the four ECDSA signatures of the card have a high s.
    for digest in (0..4).map(|index| hash(&[&[index]])) {
        let signature = satochip.sign(Algorithm::Schnorr, &digest).await.unwrap();
        let signature = schnorr::Signature::try_from(&signature[..]).unwrap();
        let schnorr_key = schnorr::VerifyingKey::from_slice(&x(&key)).unwrap();
        schnorr_key.verify_raw(&digest, &signature).unwrap();

        let signature = satochip.sign(Algorithm::Ecdsa, &digest).await.unwrap();
        let signature = Signature::from_slice(&signature).unwrap();
        assert_eq!(signature.normalize_s(), signature);
        key.verify_prehash(&digest, &signature).unwrap();
    }
    let signing = [SIGN_SCHNORR, SIGN_ECDSA].repeat(4);
    assert_eq!(seen(&card), [&OPENING[..], &signing].concat());
}

#[tokio::test]
async fn a_pin_is_sent_only_when_it_can_help() {
    for (tries, pin, last_try, expected, sent) in [
        (5, None, false, "LOCKED: 5", false),
        (1, None, true, "LOCKED: 1", false),
        (1, Some(PIN), false, "LOCKED: 1", false),
        (0, Some(PIN), true, "BLOCKED", false),
        (0, None, false, "BLOCKED", false),
        (3, Some("000000"), false, "WRONG_PIN: 2", true),
        (1, Some("000000"), true, "BLOCKED", true),
    ] {
        let card = shared(ready());
        *card.lock().unwrap().tries() = tries;
        let pin = pin.map(|pin| Zeroizing::new(pin.to_owned()));
        let result = open(Tap::new(&card), None, pin, last_try).await;
        assert_eq!(error(result), expected);
        assert_eq!(seen(&card), OPENING[..if sent { 3 } else { 2 }]);
    }
    let card = shared(ready());
    *card.lock().unwrap().tries() = 1;
    let pin = Some(Zeroizing::new(PIN.to_owned()));
    open(Tap::new(&card), None, pin, true).await.unwrap();
    assert_eq!(*card.lock().unwrap().tries(), 5);
}

#[tokio::test]
async fn a_card_that_cannot_be_used_gets_no_pin() {
    let version = |version| changed(|applet| applet.version = version);
    let policies = |policies| changed(|applet| applet.policies = policies);
    for (applet, expected) in [
        (version([0, 15, 0, 9]), "OLD_APPLET"),
        (version([0, 16, 0, 0]), "OLD_APPLET"),
        (changed(|applet| applet.two_factor = 1), "TWO_FACTOR"),
        (policies([0, 1, 0, 0, 0, 0]), "SCHNORR_OFF"),
        (policies([0, 0, 2, 0, 0, 0]), "SCHNORR_OFF"),
        (empty(), "EMPTY"),
        (empty().with_pin(PIN, CODE), "EMPTY"),
    ] {
        let card = shared(applet);
        assert_eq!(error(open_tap(Tap::new(&card)).await), expected);
        assert!(!seen(&card).contains(&VERIFY_PIN));
        let result = setup(Tap::new(&card), new_keys(), &Memory::default()).await;
        if expected == "EMPTY" {
            assert!(result.is_ok());
        } else {
            assert_eq!(error(result), expected);
            assert!(!seen(&card).contains(&VERIFY_PIN));
        }
    }
    // Policies for contactless use and for features of others do not matter here.
    for applet in [version([0, 16, 0, 2]), policies([1, 0, 0, 1, 1, 1])] {
        open_tap(Tap::new(&shared(applet))).await.unwrap();
    }
}

#[tokio::test]
async fn another_card_gets_no_pin() {
    let card = shared(ready());
    let identity = card.lock().unwrap().identity();
    let pin = || Some(Zeroizing::new(PIN.to_owned()));
    let other = Applet::new("b").identity();
    let result = open(Tap::new(&card), Some(other), pin(), false).await;
    assert_eq!(error(result), "OTHER_CARD");
    assert_eq!(seen(&card), OPENING[..2]);
    let result = open(Tap::new(&card), Some(identity), pin(), false).await;
    assert!(result.is_ok());
}

#[tokio::test]
async fn a_new_card_gets_the_pin_the_recovery_code_and_the_seed() {
    let card = shared(empty());
    let result = setup(Tap::new(&card), new_keys(), &Memory::default()).await;
    let (mut satochip, opened) = result.unwrap();
    assert_eq!(opened.public_key, KEY);
    assert_eq!(opened.kept_code, Some(false));
    assert!(card.lock().unwrap().holds(PIN, CODE));
    let digest = hash(&[]);
    satochip.sign(Algorithm::Schnorr, &digest).await.unwrap();
    let order = [
        STATUS,
        OPEN_CHANNEL,
        SETUP,
        VERIFY_PIN,
        IMPORT_SEED,
        DERIVE_KEY,
        COPY_KEY,
        SIGN_SCHNORR,
    ];
    assert_eq!(seen(&card), order);
}

#[tokio::test]
async fn a_new_pin_has_6_to_16_digits() {
    for pin in ["12345", "12345678901234567", "12345a", ""] {
        let card = shared(empty());
        let mut keys = new_keys();
        keys.pin = Zeroizing::new(pin.into());
        let result = setup(Tap::new(&card), keys, &Memory::default()).await;
        assert_eq!(error(result), "FAILED: a new PIN has 6 to 16 digits");
        assert_eq!(seen(&card), OPENING[..2]);
    }
}

#[tokio::test]
async fn setup_keeps_the_pin_and_the_recovery_code_of_a_card() {
    let card = shared(empty().with_pin("old!", "old recovery"));
    let result = setup(Tap::new(&card), new_keys(), &Memory::default()).await;
    assert_eq!(error(result), "WRONG_PIN: 4");
    assert!(!seen(&card).contains(&IMPORT_SEED));

    let mut keys = new_keys();
    keys.pin = Zeroizing::new("old!".into());
    let result = setup(Tap::new(&card), keys, &Memory::default()).await;
    let (_, opened) = result.unwrap();
    assert_eq!(opened.public_key, KEY);
    assert_eq!(opened.kept_code, Some(true));
    assert!(card.lock().unwrap().holds("old!", "old recovery"));
}

#[tokio::test]
async fn setup_does_not_touch_a_card_with_keys() {
    let card = shared(ready());
    let result = setup(Tap::new(&card), new_keys(), &Memory::default()).await;
    assert_eq!(error(result), "NOT_EMPTY");
    assert_eq!(seen(&card), OPENING[..2]);
}

fn assert_nothing_twice(card: &Shared) {
    let mut seen = seen(card);
    let count = seen.len();
    seen.sort();
    seen.dedup();
    assert_eq!(seen.len(), count);
}

#[tokio::test]
async fn setup_goes_on_after_a_card_was_lost_at_any_command() {
    for old_pin in [false, true] {
        for loss in [Loss::BeforeCommand, Loss::AfterCommand] {
            for command in 0..if old_pin { 6 } else { 7 } {
                let applet = if old_pin {
                    empty().with_pin(PIN, "old recovery")
                } else {
                    empty()
                };
                let (card, memory) = (shared(applet), Memory::default());
                let tap = Tap::lost_at(&card, command, loss);
                assert_eq!(error(setup(tap, new_keys(), &memory).await), "ABSENT");
                assert_nothing_twice(&card);

                let result = setup(Tap::new(&card), new_keys(), &memory).await;
                let (_, opened) = result.unwrap();
                assert_eq!(opened.public_key, KEY, "{loss:?} {command}");
                assert_eq!(opened.kept_code, Some(old_pin));
                let code = if old_pin { "old recovery" } else { CODE };
                assert!(card.lock().unwrap().holds(PIN, code));
                assert_nothing_twice(&card);
            }
        }
    }
}

#[tokio::test]
async fn setup_goes_on_only_with_the_same_card_and_seed() {
    let (first, memory) = (shared(empty()), Memory::default());
    let after_seed = Tap::lost_at(&first, 4, Loss::AfterCommand);
    assert_eq!(
        error(setup(after_seed, new_keys(), &memory).await),
        "ABSENT"
    );

    let foreign = Applet::new("b").with_pin(PIN, CODE).with_seed(&[7; 64]);
    let foreign = shared(foreign);
    let result = setup(Tap::new(&foreign), new_keys(), &memory).await;
    assert_eq!(error(result), "NOT_EMPTY");
    let mut other_seed = new_keys();
    other_seed.seed = Zeroizing::new(vec![7; 64]);
    let result = setup(Tap::new(&first), other_seed, &memory).await;
    assert_eq!(error(result), "NOT_EMPTY");
    assert!(!seen(&first).contains(&VERIFY_PIN));

    let new_card = shared(Applet::new("c"));
    let result = setup(Tap::new(&new_card), new_keys(), &memory).await;
    assert_eq!(result.unwrap().1.kept_code, Some(false));
    assert!(new_card.lock().unwrap().holds(PIN, CODE));

    // The card still has the first recovery code, so a newer one does not count.
    let mut other_code = new_keys();
    other_code.recovery_code = Zeroizing::new("fedcba9876543210".into());
    let result = setup(Tap::new(&first), other_code, &memory).await;
    assert_eq!(result.unwrap().1.kept_code, Some(true));
    let result = setup(Tap::new(&first), new_keys(), &memory).await;
    assert_eq!(result.unwrap().1.kept_code, Some(false));
}

#[tokio::test]
async fn a_lost_card_ends_open_and_sign() {
    for loss in [Loss::BeforeCommand, Loss::AfterCommand] {
        for command in 0..OPENING.len() {
            let card = shared(ready());
            let result = open_tap(Tap::lost_at(&card, command, loss)).await;
            assert_eq!(error(result), "ABSENT");
            let reached = command + usize::from(loss == Loss::AfterCommand);
            assert_eq!(seen(&card), OPENING[..reached]);
        }
        for algorithm in [Algorithm::Schnorr, Algorithm::Ecdsa] {
            let card = shared(ready());
            let tap = Tap::lost_at(&card, OPENING.len(), loss);
            let (mut satochip, _) = open_tap(tap).await.unwrap();
            let result = satochip.sign(algorithm, &hash(&[])).await;
            assert_eq!(error(result), "ABSENT");
        }
    }
}

/// Runs a card through its opening and both signatures while the reply to one command is changed.
async fn run_with(instruction: u8, change: Edit) -> (Result<(), String>, Vec<u8>) {
    let setting_up = matches!(instruction, SETUP | IMPORT_SEED);
    let card = shared(if setting_up { empty() } else { ready() });
    let tap = Tap::new(&card);
    card.lock().unwrap().edit = Some((instruction, change));
    let result = async {
        let (mut satochip, _) = if setting_up {
            setup(tap, new_keys(), &Memory::default()).await?
        } else {
            open_tap(tap).await?
        };
        for algorithm in [Algorithm::Ecdsa, Algorithm::Schnorr] {
            satochip.sign(algorithm, &hash(&[])).await?;
        }
        Ok::<_, String>(())
    };
    let result = result.await;
    let seen = take(&mut card.lock().unwrap().seen);
    (result, seen)
}

#[tokio::test]
async fn a_broken_reply_ends_everything() {
    for instruction in [
        OPEN_CHANNEL,
        VERIFY_PIN,
        DERIVE_KEY,
        COPY_KEY,
        SETUP,
        IMPORT_SEED,
        SIGN_ECDSA,
        SIGN_SCHNORR,
    ] {
        let (result, seen) = run_with(instruction, Box::new(|reply| reply.push(0))).await;
        assert_eq!(error(result), "BAD_RESPONSE");
        assert_eq!(seen.last(), Some(&instruction));
    }
}

/// Every cut, one byte too many, and a wrong bit in every byte.
fn broken(reply: &[u8]) -> Vec<Vec<u8>> {
    let mut replies = vec![[reply, &[0]].concat()];
    for at in 0..reply.len() {
        replies.push(reply[..at].to_vec());
        replies.push(reply.to_vec());
        replies.last_mut().unwrap()[at] ^= 1 << (at % 8);
    }
    replies
}

async fn reply_to(instruction: u8) -> Vec<u8> {
    let (sender, receiver) = std::sync::mpsc::channel();
    let keep = move |reply: &mut Vec<u8>| sender.send(reply.clone()).unwrap();
    run_with(instruction, Box::new(keep)).await.0.unwrap();
    receiver.recv().unwrap()
}

#[tokio::test]
async fn no_part_of_a_reply_can_be_missing_or_wrong() {
    let exchange = reply_to(OPEN_CHANNEL).await;
    let (_, identity) = read_exchange(&exchange).unwrap();
    for reply in broken(&exchange) {
        assert_eq!(error(read_exchange(&reply)), "BAD_RESPONSE");
    }
    let derived = reply_to(DERIVE_KEY).await;
    let key = read_key(&derived, &identity).unwrap();
    for reply in broken(&derived) {
        assert_eq!(error(read_key(&reply, &identity)), "BAD_RESPONSE");
    }
    let copied = key.to_sec1_point(false);
    for (instruction, value) in [(COPY_KEY, copied.as_bytes()), (IMPORT_SEED, &x(&identity))] {
        let reply = reply_to(instruction).await;
        check_vouched(&reply, value, &identity).unwrap();
        let other_value = check_vouched(&reply, &[4; 65], &identity);
        assert_eq!(error(other_value), "BAD_RESPONSE");
        for reply in broken(&reply) {
            assert_eq!(
                error(check_vouched(&reply, value, &identity)),
                "BAD_RESPONSE"
            );
        }
    }

    let card = shared(ready());
    let (mut satochip, _) = open_tap(Tap::new(&card)).await.unwrap();
    for (instruction, algorithm, size) in [
        (SIGN_SCHNORR, Algorithm::Schnorr, 64),
        (SIGN_ECDSA, Algorithm::Ecdsa, 72),
        (SECURED, Algorithm::Schnorr, 98),
    ] {
        for index in 0..=2 * size {
            let break_it = move |reply: &mut Vec<u8>| {
                let mut replies = broken(reply);
                *reply = replies.swap_remove(index % replies.len());
            };
            card.lock().unwrap().edit = Some((instruction, Box::new(break_it)));
            let result = satochip.sign(algorithm, &hash(&[])).await;
            assert_eq!(error(result), "BAD_RESPONSE");
        }
    }
}

#[tokio::test]
async fn a_broken_status_ends_everything() {
    for size in 0..15 {
        let (result, seen) = run_with(STATUS, Box::new(move |reply| reply.truncate(size))).await;
        assert_eq!(error(result), "BAD_RESPONSE");
        assert_eq!(seen, [STATUS]);
    }
    let (result, seen) = run_with(STATUS, Box::new(|reply| reply[11] = 0)).await;
    assert_eq!(
        (error(result).as_str(), seen),
        ("BAD_RESPONSE", vec![STATUS])
    );
    let (result, _) = run_with(STATUS, Box::new(|reply| reply.extend([1; 40]))).await;
    assert_eq!(result, Ok(()));
}

#[tokio::test]
async fn an_old_reply_is_refused() {
    let card = shared(ready());
    let (mut satochip, _) = open_tap(Tap::new(&card)).await.unwrap();
    let mut first = None;
    let replay = move |reply: &mut Vec<u8>| {
        *reply = first.get_or_insert_with(|| reply.clone()).clone();
    };
    card.lock().unwrap().edit = Some((SECURED, Box::new(replay)));
    let digest = hash(&[]);
    satochip.sign(Algorithm::Schnorr, &digest).await.unwrap();
    let result = satochip.sign(Algorithm::Schnorr, &digest).await;
    assert_eq!(error(result), "BAD_RESPONSE");
}

#[tokio::test]
async fn a_policy_that_changes_later_and_other_status_words_are_named() {
    let card = shared(ready());
    let (mut satochip, _) = open_tap(Tap::new(&card)).await.unwrap();
    card.lock().unwrap().policies = [0, 1, 0, 0, 0, 0];
    let result = satochip.sign(Algorithm::Schnorr, &[0; 32]).await;
    assert_eq!(error(result), "SCHNORR_OFF");
    card.lock().unwrap().master = None;
    let result = satochip.sign(Algorithm::Ecdsa, &[0; 32]).await;
    assert_eq!(error(result), "FAILED: the card answered 9c14");
}

struct Silent;

impl Card for Silent {
    async fn transmit(&mut self, _: Vec<u8>) -> Result<Reply, String> {
        pending().await
    }
}

#[tokio::test(start_paused = true)]
async fn a_silent_card_counts_as_gone() {
    let start = tokio::time::Instant::now();
    assert_eq!(error(open(Silent, None, None, false).await), "ABSENT");
    assert_eq!(start.elapsed().as_secs(), 10);
}
