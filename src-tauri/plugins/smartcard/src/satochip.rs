//! The card application Satochip, from version 0.16-0.1 on. Adapted from Satochip-Java, see NOTICE.
//! Every reply counts as untrusted: each length, point and signature is checked.

use std::{collections::HashMap, sync::Mutex, time::Duration};

use aes::{
    cipher::{block_padding::Pkcs7, BlockDecryptMut, BlockEncryptMut, KeyIvInit},
    Aes128,
};
use hmac::{Hmac, Mac};
use k256::{
    ecdh::EphemeralSecret,
    ecdsa::{signature::hazmat::PrehashVerifier, Signature, VerifyingKey},
    schnorr,
};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use tokio::time::timeout;
use zeroize::Zeroizing;

use crate::transport::{Card, BAD_RESPONSE};

pub const APPLICATION: &[u8] = b"SatoChip";
pub const PATH: &str = "m/86'/1'/0'/0/0";
const PATH_INDEXES: [u32; 5] = [0x8000_0056, 0x8000_0001, 0x8000_0000, 0, 0];

const CLASS: u8 = 0xB0;
const STATUS: u8 = 0x3C;
const SETUP: u8 = 0x2A;
const VERIFY_PIN: u8 = 0x42;
const IMPORT_SEED: u8 = 0x6C;
const DERIVE_KEY: u8 = 0x6D;
const COPY_KEY: u8 = 0x7C;
const SIGN_ECDSA: u8 = 0x7A;
const SIGN_SCHNORR: u8 = 0x7B;
const OPEN_CHANNEL: u8 = 0x81;
const SECURED: u8 = 0x82;
/// The key that `DERIVE_KEY` made last.
const DERIVED: u8 = 0xFF;

/// A card computes a Schnorr signature in several slow steps, and over NFC it gets little power.
const LIMIT: Duration = Duration::from_secs(10);
const PIN_TRIES: u8 = 5;
const RECOVERY_TRIES: u8 = 3;

/// Reads the answer to SELECT.
pub fn has_application(status: u16) -> Result<bool, String> {
    match status {
        0x9000 => Ok(true),
        // Without NFC the application refuses to be selected. The second word is that of the
        // system of the card for this case.
        0x9C48 | 0x6999 => Err("NFC_OFF".into()),
        _ => Ok(false),
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Algorithm {
    Schnorr,
    Ecdsa,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    public_key: String,
    identity: String,
    version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    kept_code: Option<bool>,
}

pub struct NewKeys {
    pub pin: Zeroizing<String>,
    pub recovery_code: Zeroizing<String>,
    pub seed: Zeroizing<Vec<u8>>,
    pub last_try: bool,
}

/// Hashes of what this app began to write on a card. After a lost card nobody knows how far the
/// setup came, and the card does not tell whose recovery code or seed it holds.
#[derive(Clone, Copy, Default)]
pub struct Begun {
    recovery_code: Option<[u8; 32]>,
    seed: Option<[u8; 32]>,
}
pub type Memory = Mutex<HashMap<[u8; 32], Begun>>;

/// An unlocked card with its key ready for signatures.
pub struct Satochip<C> {
    channel: Channel<C>,
    key: VerifyingKey,
}

pub async fn open<C: Card>(
    card: C,
    expected_identity: Option<[u8; 32]>,
    pin: Option<Zeroizing<String>>,
    last_try: bool,
) -> Result<(Satochip<C>, Opened), String> {
    let (mut channel, status) = Channel::open(card).await?;
    if expected_identity.is_some_and(|expected| expected != x(&channel.identity)) {
        return Err("OTHER_CARD".into());
    }
    status.usable()?;
    if !status.set_up || !status.seeded {
        return Err("EMPTY".into());
    }
    let pin = pin.as_ref().map(|pin| pin.as_str());
    channel.unlock(status.tries, pin, last_try).await?;
    channel.load_key(status.version).await
}

pub async fn setup<C: Card>(
    card: C,
    new: NewKeys,
    memory: &Memory,
) -> Result<(Satochip<C>, Opened), String> {
    let (mut channel, status) = Channel::open(card).await?;
    status.usable()?;
    let identity = x(&channel.identity);
    let recovery_code = Some(Sha256::digest(new.recovery_code.as_bytes()).into());
    let seed = Some(Sha256::digest(&*new.seed).into());
    let begun = memory.lock().unwrap().get(&identity).copied();
    let begun = begun.unwrap_or_default();
    if status.seeded && begun.seed != seed {
        return Err("NOT_EMPTY".into());
    }

    let mut tries = status.tries;
    let mut kept_code = begun.recovery_code != recovery_code;
    if !status.set_up {
        let digits = new.pin.bytes().all(|byte| byte.is_ascii_digit());
        if !digits || !(6..=16).contains(&new.pin.len()) {
            return Err("FAILED: a new PIN has 6 to 16 digits".into());
        }
        let begun = Begun {
            recovery_code,
            seed: None,
        };
        memory.lock().unwrap().insert(identity, begun);
        let (pin, code) = (new.pin.as_bytes(), new.recovery_code.as_bytes());
        // The empty field in front is a default PIN, which the application skips.
        let head = [0, PIN_TRIES, RECOVERY_TRIES, pin.len() as u8];
        let data = Zeroizing::new([&head, pin, &[code.len() as u8], code].concat());
        Reader::new(&channel.command(SETUP, 0, 0, &data).await?).end()?;
        (tries, kept_code) = (PIN_TRIES, false);
    }

    channel.unlock(tries, Some(&new.pin), new.last_try).await?;
    if !status.seeded {
        memory.lock().unwrap().entry(identity).or_default().seed = seed;
        let size = new.seed.len() as u8;
        let reply = channel.command(IMPORT_SEED, size, 0, &new.seed).await?;
        check_vouched(&reply, &identity, &channel.identity)?;
    }
    let (card, mut opened) = channel.load_key(status.version).await?;
    opened.kept_code = Some(kept_code);
    Ok((card, opened))
}

impl<C: Card> Satochip<C> {
    pub async fn sign(
        &mut self,
        algorithm: Algorithm,
        digest: &[u8; 32],
    ) -> Result<[u8; 64], String> {
        match algorithm {
            Algorithm::Schnorr => {
                let reply = self.channel.command(SIGN_SCHNORR, 0, 0, digest).await?;
                let bytes: [u8; 64] = reply[..].try_into().map_err(|_| BAD_RESPONSE)?;
                let signature = schnorr::Signature::try_from(&bytes[..]);
                let key = schnorr::VerifyingKey::from_bytes(&x(&self.key));
                key.and_then(|key| key.verify_raw(digest, &signature?))
                    .map_err(|_| BAD_RESPONSE)?;
                Ok(bytes)
            }
            Algorithm::Ecdsa => {
                let command = self.channel.command(SIGN_ECDSA, DERIVED, 0, digest);
                let signature = low_s(&command.await?)?;
                self.key
                    .verify_prehash(digest, &signature)
                    .map_err(|_| BAD_RESPONSE)?;
                Ok(signature.to_bytes().into())
            }
        }
    }
}

/// The encrypted connection to a card. Only the status and the exchange of keys go in clear.
struct Channel<C> {
    card: C,
    identity: VerifyingKey,
    keys: ChannelKeys,
}

impl<C: Card> Channel<C> {
    async fn open(mut card: C) -> Result<(Self, Status), String> {
        let status = send(&mut card, apdu(STATUS, 0, 0, &[])).await?;
        let status = Status::read(&status)?;
        let secret = EphemeralSecret::random(&mut OsRng);
        let ours = VerifyingKey::from(secret.public_key()).to_encoded_point(false);
        let reply = send(&mut card, apdu(OPEN_CHANNEL, 0, 0, ours.as_bytes())).await?;
        let (theirs, identity) = read_exchange(&reply)?;
        let shared = secret.diffie_hellman(&theirs.into());
        let channel = Self {
            card,
            identity,
            keys: ChannelKeys::new(shared.raw_secret_bytes()),
        };
        Ok((channel, status))
    }

    async fn command(
        &mut self,
        instruction: u8,
        p1: u8,
        p2: u8,
        data: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, String> {
        let plain = Zeroizing::new(apdu(instruction, p1, p2, data));
        let mut random = [0; 12];
        OsRng.fill_bytes(&mut random);
        let sealed = apdu(SECURED, 0, 0, &self.keys.seal(&plain, random));
        let reply = send(&mut self.card, sealed).await?;
        if reply.is_empty() {
            return Ok(Zeroizing::default());
        }
        self.keys.unseal(&reply)
    }

    async fn unlock(&mut self, tries: u8, pin: Option<&str>, last_try: bool) -> Result<(), String> {
        match pin {
            _ if tries == 0 => Err("BLOCKED".into()),
            Some(pin) if tries > 1 || last_try => {
                Reader::new(&self.command(VERIFY_PIN, 0, 0, pin.as_bytes()).await?).end()
            }
            _ => Err(format!("LOCKED: {tries}")),
        }
    }

    async fn load_key(mut self, version: String) -> Result<(Satochip<C>, Opened), String> {
        let path = PATH_INDEXES.map(u32::to_be_bytes).concat();
        let depth = PATH_INDEXES.len() as u8;
        let reply = self.command(DERIVE_KEY, depth, 0x40, &path).await?;
        let key = read_key(&reply, &self.identity)?;
        // Schnorr signatures need a second place for the key. 1 copies it without a tweak.
        let reply = self.command(COPY_KEY, DERIVED, 1, &[]).await?;
        let copied = key.to_encoded_point(false);
        check_vouched(&reply, copied.as_bytes(), &self.identity)?;
        let opened = Opened {
            public_key: hex::encode(key.to_encoded_point(true)),
            identity: hex::encode(x(&self.identity)),
            version,
            kept_code: None,
        };
        Ok((Satochip { channel: self, key }, opened))
    }
}

struct ChannelKeys {
    cipher: Zeroizing<Vec<u8>>,
    mac: Zeroizing<Vec<u8>>,
    counter: u32,
}

impl ChannelKeys {
    fn new(shared_x: &[u8]) -> Self {
        let mut cipher = mac(shared_x, b"sc_key");
        cipher.truncate(16);
        Self {
            cipher,
            mac: mac(shared_x, b"sc_mac"),
            counter: 1,
        }
    }

    /// The card takes only odd counters that grow. Its reply has the even one in between.
    fn seal(&mut self, command: &[u8], random: [u8; 12]) -> Vec<u8> {
        let mut iv = [0; 16];
        iv[..12].copy_from_slice(&random);
        iv[12..].copy_from_slice(&self.counter.to_be_bytes());
        self.counter += 2;
        let sealed = cbc::Encryptor::<Aes128>::new(self.cipher[..].into(), &iv.into())
            .encrypt_padded_vec_mut::<Pkcs7>(command);
        let size = (sealed.len() as u16).to_be_bytes();
        let data = [&iv[..], &size, &sealed].concat();
        let mac = mac(&self.mac, &data);
        [&data[..], &[0, 20], &mac].concat()
    }

    /// Replies have no MAC. The counter at least refuses an old one.
    fn unseal(&self, reply: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
        let mut read = Reader::new(reply);
        let iv = read.take(16)?;
        let sealed = read.sized()?;
        read.end()?;
        if iv[12..] != (self.counter - 1).to_be_bytes() {
            return Err(BAD_RESPONSE.into());
        }
        cbc::Decryptor::<Aes128>::new(self.cipher[..].into(), iv.into())
            .decrypt_padded_vec_mut::<Pkcs7>(sealed)
            .map(Zeroizing::new)
            .map_err(|_| BAD_RESPONSE.into())
    }
}

/// What a card says about itself, in clear and without a signature.
struct Status {
    version: String,
    tries: u8,
    two_factor: bool,
    seeded: bool,
    set_up: bool,
    schnorr_off: bool,
}

impl Status {
    fn read(reply: &[u8]) -> Result<Self, String> {
        let [a, b, c, d, rest @ ..] = reply else {
            return Err(BAD_RESPONSE.into());
        };
        if [*a, *b, *c, *d] < [0, 16, 0, 1] {
            return Err("OLD_APPLET".into());
        }
        // The 1 stands for the encrypted channel, which these versions cannot switch off.
        let [tries, _, _, _, two_factor, seeded, set_up, 1, _, schnorr, nostr, ..] = *rest else {
            return Err(BAD_RESPONSE.into());
        };
        Ok(Self {
            version: format!("{a}.{b}-{c}.{d}"),
            tries,
            two_factor: two_factor != 0,
            seeded: seeded != 0,
            set_up: set_up != 0,
            // The policy for Nostr guards COPY_KEY.
            schnorr_off: schnorr != 0 || nostr != 0,
        })
    }

    fn usable(&self) -> Result<(), String> {
        if self.two_factor {
            return Err("TWO_FACTOR".into());
        }
        if self.schnorr_off {
            return Err("SCHNORR_OFF".into());
        }
        Ok(())
    }
}

fn mac(key: &[u8], message: &[u8]) -> Zeroizing<Vec<u8>> {
    let mac = Hmac::<Sha1>::new_from_slice(key).expect("HMAC takes keys of any size");
    Zeroizing::new(mac.chain_update(message).finalize().into_bytes().to_vec())
}

fn apdu(instruction: u8, p1: u8, p2: u8, data: &[u8]) -> Vec<u8> {
    [&[CLASS, instruction, p1, p2, data.len() as u8], data].concat()
}

/// Sends a command exactly once. A second PIN command would cost a try, and a second sealed
/// command would close the channel.
async fn send(card: &mut impl Card, command: Vec<u8>) -> Result<Vec<u8>, String> {
    let reply = timeout(LIMIT, card.transmit(command)).await;
    let reply = reply.map_err(|_| "ABSENT")??;
    match reply.status {
        0x9000 => Ok(reply.data),
        0x63C1..=0x63CF => Err(format!("WRONG_PIN: {}", reply.status & 0x0F)),
        0x63C0 | 0x9C0C => Err("BLOCKED".into()),
        0x9C4A => Err("SCHNORR_OFF".into()),
        status => Err(format!("FAILED: the card answered {status:04x}")),
    }
}

/// Walks over a reply. Nothing may be missing and nothing may be left.
struct Reader<'a> {
    reply: &'a [u8],
    at: usize,
}

struct Signed<'a> {
    message: &'a [u8],
    signature: Signature,
}

impl<'a> Reader<'a> {
    fn new(reply: &'a [u8]) -> Self {
        Self { reply, at: 0 }
    }

    fn take(&mut self, size: usize) -> Result<&'a [u8], String> {
        let part = self.reply.get(self.at..self.at + size);
        self.at += size;
        part.ok_or(BAD_RESPONSE.into())
    }

    fn sized(&mut self) -> Result<&'a [u8], String> {
        let size = self.take(2)?;
        self.take(u16::from_be_bytes([size[0], size[1]]).into())
    }

    /// A signature of the card covers everything in front of it.
    fn signed(&mut self) -> Result<Signed<'a>, String> {
        let message = &self.reply[..self.at];
        let signature = low_s(self.sized()?)?;
        Ok(Signed { message, signature })
    }

    fn end(self) -> Result<(), String> {
        if self.at == self.reply.len() {
            Ok(())
        } else {
            Err(BAD_RESPONSE.into())
        }
    }
}

impl Signed<'_> {
    fn by(&self, key: &VerifyingKey) -> bool {
        let digest = Sha256::digest(self.message);
        key.verify_prehash(&digest, &self.signature).is_ok()
    }
}

fn low_s(der: &[u8]) -> Result<Signature, String> {
    let signature = Signature::from_der(der).map_err(|_| BAD_RESPONSE)?;
    Ok(signature.normalize_s().unwrap_or(signature))
}

fn x(key: &VerifyingKey) -> [u8; 32] {
    let point = key.to_encoded_point(true);
    point.as_bytes()[1..].try_into().expect("a compressed key")
}

/// The card sends only the x of a key. The signature tells which of the two points it is.
fn signer(x: &[u8], signed: &Signed) -> Result<VerifyingKey, String> {
    [2, 3]
        .into_iter()
        .filter_map(|sign| VerifyingKey::from_sec1_bytes(&[&[sign], x].concat()).ok())
        .find(|key| signed.by(key))
        .ok_or(BAD_RESPONSE.into())
}

/// `x | signature of this key | signature of the identity | x of the identity`
fn read_exchange(reply: &[u8]) -> Result<(VerifyingKey, VerifyingKey), String> {
    let mut read = Reader::new(reply);
    let x = read.sized()?;
    let own = read.signed()?;
    let vouched = read.signed()?;
    let identity = read.sized()?;
    read.end()?;
    Ok((signer(x, &own)?, signer(identity, &vouched)?))
}

/// `chain code | x | signature of this key | signature of the identity`
fn read_key(reply: &[u8], identity: &VerifyingKey) -> Result<VerifyingKey, String> {
    let mut read = Reader::new(reply);
    read.take(32)?;
    let x = read.sized()?;
    let own = read.signed()?;
    let vouched = read.signed()?;
    read.end()?;
    let key = signer(x, &own)?;
    if !vouched.by(identity) {
        return Err(BAD_RESPONSE.into());
    }
    Ok(key)
}

/// `value | signature of the identity`
fn check_vouched(reply: &[u8], expected: &[u8], identity: &VerifyingKey) -> Result<(), String> {
    let mut read = Reader::new(reply);
    let value = read.sized()?;
    let vouched = read.signed()?;
    read.end()?;
    if value != expected || !vouched.by(identity) {
        return Err(BAD_RESPONSE.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
