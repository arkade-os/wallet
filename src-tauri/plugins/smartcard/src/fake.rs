//! A card for the tests. It answers like the applet 0.16-0.1 byte for byte, with its checks in the
//! same order. It shares no code with the client, or both could be wrong in the same way.

use std::sync::{Arc, Mutex};

use aes::{
    cipher::{block_padding::NoPadding, BlockDecryptMut, BlockEncryptMut, KeyIvInit},
    Aes128,
};
use hmac::{Hmac, Mac};
use k256::{
    ecdsa::{signature::hazmat::PrehashSigner, Signature, SigningKey},
    schnorr, NonZeroScalar, PublicKey, SecretKey,
};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};

use crate::transport::{Card, Reply};

pub const SELECT: &[u8] = b"\x00\xA4\x04\x00\x08SatoChip";
type Answer = Result<Vec<u8>, u16>;
pub type Edit = Box<dyn FnMut(&mut Vec<u8>) + Send>;

struct Code {
    value: Vec<u8>,
    tries: u8,
    limit: u8,
}

struct Channel {
    cipher: [u8; 16],
    mac: [u8; 20],
    counter: u32,
}

pub struct Applet {
    pub version: [u8; 4],
    pub two_factor: u8,
    /// NFC, Schnorr, Nostr, Liquid, MuSig2, random.
    pub policies: [u8; 6],
    pub contactless: bool,
    pub master: Option<([u8; 32], [u8; 32])>,
    identity: SigningKey,
    pin: Option<Code>,
    recovery: Option<Code>,
    set_up: bool,
    personalized: bool,
    selected: bool,
    unlocked: bool,
    channel: Option<Channel>,
    derived: Option<SecretKey>,
    copied: Option<SecretKey>,
    drawn: u32,
    /// The instructions that reached the applet, the sealed ones without their envelope.
    pub seen: Vec<u8>,
    /// Changes the data of the reply to one instruction. `0x82` is the sealed form of any reply.
    pub edit: Option<(u8, Edit)>,
}

pub fn hash(parts: &[&[u8]]) -> [u8; 32] {
    Sha256::digest(parts.concat()).into()
}

fn hmac_sha1(key: &[u8], data: &[u8]) -> [u8; 20] {
    let mac = Hmac::<Sha1>::new_from_slice(key).unwrap();
    mac.chain_update(data).finalize().into_bytes().into()
}

fn hmac_sha512(key: &[u8], data: &[u8]) -> ([u8; 32], [u8; 32]) {
    let mac = Hmac::<Sha512>::new_from_slice(key).unwrap();
    let bytes = mac.chain_update(data).finalize().into_bytes();
    (
        bytes[..32].try_into().unwrap(),
        bytes[32..].try_into().unwrap(),
    )
}

fn point(key: &SecretKey) -> Vec<u8> {
    use k256::elliptic_curve::sec1::ToEncodedPoint;
    key.public_key().to_encoded_point(false).as_bytes().to_vec()
}

fn code_size(size: u8) -> Result<(), u16> {
    (4..=16).contains(&size).then_some(()).ok_or(0x9C0F)
}

/// BIP32 for private keys: `(key, chain code)` of the child.
pub fn child(parent: &([u8; 32], [u8; 32]), index: u32) -> ([u8; 32], [u8; 32]) {
    let key = SecretKey::from_slice(&parent.0).unwrap();
    let public = point(&key);
    let head = if index >> 31 == 1 {
        [&[0][..], &parent.0].concat()
    } else {
        [&[2 | (public[64] & 1)][..], &public[1..33]].concat()
    };
    let (left, chain) = hmac_sha512(&parent.1, &[&head[..], &index.to_be_bytes()[..]].concat());
    let left = NonZeroScalar::try_from(&left[..]).unwrap();
    let sum = *left + *key.to_nonzero_scalar();
    (sum.to_bytes().into(), chain)
}

impl Applet {
    pub fn new(name: &str) -> Self {
        Self {
            version: [0, 16, 0, 1],
            two_factor: 0,
            policies: [0; 6],
            contactless: false,
            master: None,
            identity: SigningKey::from_slice(&hash(&[b"identity", name.as_bytes()])).unwrap(),
            pin: None,
            recovery: None,
            set_up: false,
            personalized: false,
            selected: false,
            unlocked: false,
            channel: None,
            derived: None,
            copied: None,
            drawn: 0,
            seen: Vec::new(),
            edit: None,
        }
    }

    pub fn with_pin(mut self, pin: &str, recovery_code: &str) -> Self {
        let field = |value: &str| [&[value.len() as u8], value.as_bytes()].concat();
        let data = [&[0, 5, 3][..], &field(pin), &field(recovery_code)].concat();
        self.setup(&data).unwrap();
        self
    }

    pub fn with_seed(mut self, seed: &[u8]) -> Self {
        self.master = Some(hmac_sha512(b"Bitcoin seed", seed));
        self
    }

    pub fn identity(&self) -> [u8; 32] {
        let point = self.identity.verifying_key().to_encoded_point(false);
        point.as_bytes()[1..33].try_into().unwrap()
    }

    pub fn tries(&mut self) -> &mut u8 {
        &mut self.pin.as_mut().unwrap().tries
    }

    pub fn holds(&self, pin: &str, recovery_code: &str) -> bool {
        let same = |code: &Option<Code>, value: &str| {
            code.as_ref()
                .is_some_and(|code| code.value == value.as_bytes())
        };
        same(&self.pin, pin) && same(&self.recovery, recovery_code)
    }

    /// Power off and on.
    pub fn reset(&mut self) {
        self.selected = false;
        self.log_out();
        self.derived = None;
        self.copied = None;
    }

    /// The reply with the status word at its end.
    pub fn transmit(&mut self, command: &[u8]) -> Vec<u8> {
        let (data, status) = match self.process(command) {
            Ok(data) => (data, 0x9000),
            Err(status) => (Vec::new(), status),
        };
        [&data[..], &status.to_be_bytes()].concat()
    }

    fn log_out(&mut self) {
        self.unlocked = false;
        self.channel = None;
    }

    fn random(&mut self) -> [u8; 32] {
        self.drawn += 1;
        hash(&[b"random", &self.drawn.to_be_bytes()])
    }

    /// DER, with a high s for every second signature.
    fn ecdsa(&mut self, key: &SigningKey, digest: &[u8; 32]) -> Vec<u8> {
        self.drawn += 1;
        let low: Signature = key.sign_prehash(digest).unwrap();
        let signature = if self.drawn.is_multiple_of(2) {
            low
        } else {
            Signature::from_scalars(low.r().to_bytes(), (-*low.s()).to_bytes()).unwrap()
        };
        signature.to_der().as_bytes().to_vec()
    }

    fn append_signature(&mut self, key: &SigningKey, data: &mut Vec<u8>) {
        let signature = self.ecdsa(key, &hash(&[data]));
        data.extend((signature.len() as u16).to_be_bytes());
        data.extend(signature);
    }

    fn edited(&mut self, instruction: u8, mut data: Vec<u8>) -> Vec<u8> {
        if let Some((wanted, change)) = &mut self.edit {
            if *wanted == instruction {
                change(&mut data);
            }
        }
        data
    }

    fn process(&mut self, command: &[u8]) -> Answer {
        let [class, instruction, p1, p2, data @ ..] = command else {
            return Err(0x6700);
        };
        if [*class, *instruction, *p1, *p2] == [0, 0xA4, 4, 0] {
            return self.select(command);
        }
        if !self.selected || *class != 0xB0 {
            return Err(0x6E00);
        }
        if *instruction == 0x3C {
            self.seen.push(0x3C);
            let status = self.status();
            return Ok(self.edited(0x3C, status));
        }
        let data = match data {
            [size, data @ ..] if data.len() == usize::from(*size) => data,
            _ => return Err(0x6700),
        };
        match *instruction {
            0x81 => {
                self.seen.push(0x81);
                self.log_out();
                let reply = self.open_channel(data)?;
                Ok(self.edited(0x81, reply))
            }
            0x82 => {
                let command = self.unwrap(data)?;
                self.seen.push(command[1]);
                let reply = self.handle(&command)?;
                let reply = self.edited(command[1], reply);
                if reply.is_empty() {
                    return Ok(reply);
                }
                let sealed = self.wrap(reply);
                Ok(self.edited(0x82, sealed))
            }
            _ => Err(0x9C20),
        }
    }

    fn select(&mut self, command: &[u8]) -> Answer {
        if command != SELECT {
            return Err(0x6A82);
        }
        self.reset();
        self.selected = self.policies[0] == 0 || !self.contactless;
        if !self.selected {
            return Err(0x9C48);
        }
        Ok(self.status())
    }

    fn status(&self) -> Vec<u8> {
        let tries = |code: &Option<Code>| match code {
            Some(code) if self.set_up => code.tries,
            _ => 0,
        };
        let mut status = self.version.to_vec();
        status.extend([tries(&self.pin), tries(&self.recovery), 0, 0]);
        status.extend([
            self.two_factor,
            self.master.is_some().into(),
            self.set_up.into(),
            1,
        ]);
        status.extend(self.policies);
        status
    }

    fn open_channel(&mut self, data: &[u8]) -> Answer {
        if data.len() < 65 {
            return Err(0x6700);
        }
        if data[0] != 4 {
            return Err(0x9C0F);
        }
        let client = PublicKey::from_sec1_bytes(&data[..65]).map_err(|_| 0x9C0F_u16)?;
        let own = SecretKey::from_slice(&self.random()).unwrap();
        let shared = k256::ecdh::diffie_hellman(own.to_nonzero_scalar(), client.as_affine());
        let shared = shared.raw_secret_bytes();
        self.channel = Some(Channel {
            cipher: hmac_sha1(shared, b"sc_key")[..16].try_into().unwrap(),
            mac: hmac_sha1(shared, b"sc_mac"),
            counter: 0,
        });
        let mut reply = [&[0, 32][..], &point(&own)[1..33]].concat();
        self.append_signature(&own.into(), &mut reply);
        let identity = self.identity.clone();
        self.append_signature(&identity, &mut reply);
        reply.extend([0, 32]);
        reply.extend(self.identity());
        Ok(reply)
    }

    fn unwrap(&mut self, data: &[u8]) -> Answer {
        let channel = self.channel.as_mut().ok_or(0x9C21_u16)?;
        if data.len() < 18 {
            return Err(0x6700);
        }
        let size = usize::from(u16::from_be_bytes([data[16], data[17]]));
        if size % 16 != 0 || data.len() < 18 + size + 2 {
            return Err(0x6700);
        }
        let (signed, tail) = data.split_at(18 + size);
        if tail[..2] != [0, 20] {
            return Err(0x9C23);
        }
        if tail.len() < 22 {
            return Err(0x6700);
        }
        if tail[2..22] != hmac_sha1(&channel.mac, signed) {
            return Err(0x9C23);
        }
        let counter = u32::from_be_bytes(data[12..16].try_into().unwrap());
        if counter % 2 == 0 || counter <= channel.counter {
            return Err(0x9C22);
        }
        let Some(next) = counter.checked_add(1) else {
            self.channel = None;
            return Err(0x9C22);
        };
        channel.counter = next;
        let iv: [u8; 16] = data[..16].try_into().unwrap();
        let mut plain = cbc::Decryptor::<Aes128>::new(&channel.cipher.into(), &iv.into())
            .decrypt_padded_vec_mut::<NoPadding>(&signed[18..])
            .unwrap();
        let padding = usize::from(*plain.last().ok_or(0x6700_u16)?);
        if padding == 0 || padding > 16 || !plain.ends_with(&vec![padding as u8; padding]) {
            return Err(0x6700);
        }
        plain.truncate(plain.len() - padding);
        if plain.len() == 4 {
            plain.push(0);
        }
        if plain.len() < 5 || 5 + usize::from(plain[4]) > plain.len() {
            return Err(0x6700);
        }
        if plain[0] != 0xB0 {
            return Err(0x6E00);
        }
        Ok(plain)
    }

    fn wrap(&mut self, mut reply: Vec<u8>) -> Vec<u8> {
        let random = self.random();
        let channel = self.channel.as_ref().unwrap();
        let mut iv = [0; 16];
        iv[..12].copy_from_slice(&random[..12]);
        iv[12..].copy_from_slice(&channel.counter.to_be_bytes());
        let padding = 16 - reply.len() % 16;
        reply.extend(vec![padding as u8; padding]);
        let sealed = cbc::Encryptor::<Aes128>::new(&channel.cipher.into(), &iv.into())
            .encrypt_padded_vec_mut::<NoPadding>(&reply);
        [&iv[..], &(sealed.len() as u16).to_be_bytes(), &sealed].concat()
    }

    fn handle(&mut self, command: &[u8]) -> Answer {
        let (instruction, p1, p2) = (command[1], command[2], command[3]);
        let data = &command[5..5 + usize::from(command[4])];
        if !self.set_up && instruction != 0x2A && (self.personalized || instruction != 0x42) {
            return Err(0x9C04);
        }
        match instruction {
            0x2A if self.set_up => Err(0x9C07),
            0x2A => self.setup(data),
            0x42 => self.verify_pin(p1, p2, data),
            0x6C => self.import_seed(p1, p2, data),
            0x6D => self.derive(p1, data),
            0x7A => self.sign_ecdsa(p1, data),
            0x7B => self.sign_schnorr(data),
            0x7C => self.copy_key(p1, p2),
            _ => Err(0x6D00),
        }
    }

    fn setup(&mut self, data: &[u8]) -> Answer {
        self.personalized = true;
        fn field(data: &[u8]) -> Result<(&[u8], &[u8]), u16> {
            let (size, rest) = data.split_first().ok_or(0x6700_u16)?;
            if *size > 0x7F {
                return Err(0x9C0F);
            }
            rest.split_at_checked(usize::from(*size)).ok_or(0x6700)
        }
        let (_, rest) = field(data)?;
        let [pin_tries, recovery_tries, rest @ ..] = rest else {
            return Err(0x6700);
        };
        if !(1..=16).contains(pin_tries) || !(1..=16).contains(recovery_tries) {
            return Err(0x9C0F);
        }
        let (pin, rest) = field(rest)?;
        code_size(pin.len() as u8)?;
        let (recovery, _) = field(rest)?;
        code_size(recovery.len() as u8)?;
        let code = |value: &[u8], limit: &u8| Code {
            value: value.to_vec(),
            tries: *limit,
            limit: *limit,
        };
        self.pin = Some(code(pin, pin_tries));
        self.recovery = Some(code(recovery, recovery_tries));
        self.master = None;
        self.set_up = true;
        Ok(Vec::new())
    }

    fn verify_pin(&mut self, p1: u8, p2: u8, data: &[u8]) -> Answer {
        if p1 != 0 {
            return Err(0x9C10);
        }
        if p2 != 0 {
            return Err(0x9C11);
        }
        let Some(pin) = &mut self.pin else {
            return Ok(Vec::new());
        };
        code_size(data.len() as u8)?;
        if pin.tries == 0 {
            return Err(0x9C0C);
        }
        self.unlocked = pin.value == data;
        if !self.unlocked {
            pin.tries -= 1;
            return Err(0x63C0 + u16::from(pin.tries));
        }
        pin.tries = pin.limit;
        Ok(Vec::new())
    }

    fn import_seed(&mut self, p1: u8, p2: u8, data: &[u8]) -> Answer {
        if !self.unlocked {
            return Err(0x9C06);
        }
        if p2 != 0 {
            return Err(0x9C11);
        }
        if self.master.is_some() {
            return Err(0x9C17);
        }
        let size = usize::from(p1);
        if !(16..=64).contains(&size) || data.len() < size {
            return Err(0x6700);
        }
        self.master = Some(hmac_sha512(b"Bitcoin seed", &data[..size]));
        let mut reply = [&[0, 32][..], &self.identity()].concat();
        let identity = self.identity.clone();
        self.append_signature(&identity, &mut reply);
        Ok(reply)
    }

    fn derive(&mut self, depth: u8, data: &[u8]) -> Answer {
        if !self.unlocked {
            return Err(0x9C06);
        }
        let mut node = self.master.ok_or(0x9C14_u16)?;
        if depth > 10 {
            return Err(0x9C10);
        }
        let path = data.get(..4 * usize::from(depth)).ok_or(0x9C0F_u16)?;
        for index in path.chunks(4) {
            node = child(&node, u32::from_be_bytes(index.try_into().unwrap()));
        }
        let key = SecretKey::from_slice(&node.0).unwrap();
        self.derived = Some(key.clone());
        let mut reply = [&node.1[..], &[0, 32], &point(&key)[1..33]].concat();
        self.append_signature(&key.into(), &mut reply);
        let identity = self.identity.clone();
        self.append_signature(&identity, &mut reply);
        Ok(reply)
    }

    fn signing_key(&self, p1: u8) -> Result<SecretKey, u16> {
        if p1 != 0xFF {
            return Err(0x9C10);
        }
        self.master.ok_or(0x9C14_u16)?;
        self.derived.clone().ok_or(0x9C13)
    }

    fn copy_key(&mut self, p1: u8, p2: u8) -> Answer {
        if !self.unlocked {
            return Err(0x9C06);
        }
        let key = self.signing_key(p1)?;
        match p2 {
            1 if self.policies[2] != 0 => return Err(0x9C4A),
            1 => self.copied = Some(key.clone()),
            _ => return Err(0x9C11),
        }
        let mut reply = [&[0, 65][..], &point(&key)].concat();
        let identity = self.identity.clone();
        self.append_signature(&identity, &mut reply);
        Ok(reply)
    }

    fn sign_ecdsa(&mut self, p1: u8, data: &[u8]) -> Answer {
        if !self.unlocked {
            return Err(0x9C06);
        }
        let key = self.signing_key(p1)?;
        let digest = data.first_chunk::<32>().ok_or(0x6700_u16)?;
        Ok(self.ecdsa(&key.into(), digest))
    }

    fn sign_schnorr(&mut self, data: &[u8]) -> Answer {
        if !self.unlocked {
            return Err(0x9C06);
        }
        if self.policies[1] != 0 {
            return Err(0x9C4A);
        }
        let key = self.copied.clone().ok_or(0x9C13_u16)?;
        let digest = data.first_chunk::<32>().ok_or(0x6700_u16)?;
        let signature = schnorr::SigningKey::from(key).sign_raw(digest, &self.random());
        Ok(signature.unwrap().to_bytes().to_vec())
    }
}

pub type Shared = Arc<Mutex<Applet>>;

pub fn shared(applet: Applet) -> Shared {
    Arc::new(Mutex::new(applet))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Loss {
    BeforeCommand,
    AfterCommand,
}

/// One tap of the card. It can be lost at a command, before or after the applet works on it.
pub struct Tap {
    applet: Shared,
    loss: Option<(usize, Loss)>,
}

impl Tap {
    pub fn new(applet: &Shared) -> Self {
        let mut card = applet.lock().unwrap();
        card.reset();
        card.seen.clear();
        assert!(card.transmit(SELECT).ends_with(&[0x90, 0]));
        drop(card);
        Self {
            applet: applet.clone(),
            loss: None,
        }
    }

    pub fn lost_at(applet: &Shared, command: usize, loss: Loss) -> Self {
        Self {
            loss: Some((command, loss)),
            ..Self::new(applet)
        }
    }
}

impl Card for Tap {
    async fn transmit(&mut self, command: Vec<u8>) -> Result<Reply, String> {
        let loss = match &mut self.loss {
            Some((0, loss)) => Some(std::mem::replace(loss, Loss::BeforeCommand)),
            Some((left, _)) => {
                *left -= 1;
                None
            }
            None => None,
        };
        if loss == Some(Loss::BeforeCommand) {
            return Err("ABSENT".into());
        }
        let reply = self.applet.lock().unwrap().transmit(&command);
        if loss == Some(Loss::AfterCommand) {
            return Err("ABSENT".into());
        }
        Reply::parse(reply)
    }
}

mod tests {
    use super::*;

    /// Test vector 1 of BIP32, as in the tests of the applet.
    #[test]
    fn keys_are_derived_like_the_applet_does_it() {
        let seed: Vec<u8> = (0..16).collect();
        let mut node = Applet::new("a").with_seed(&seed).master.unwrap();
        let public = |node: &([u8; 32], [u8; 32])| {
            let point = point(&SecretKey::from_slice(&node.0).unwrap());
            hex::encode([&[2 | (point[64] & 1)][..], &point[1..33]].concat())
        };
        let expected = "0339a36013301597daef41fbe593a02cc513d0b55527ec2df1050e2e8ff49c85c2";
        assert_eq!(public(&node), expected);
        for (index, expected) in [
            (
                0x8000_0000,
                "035a784662a4a20a65bf6aab9ae98a6c068a81c52e4b032c0fb5400c706cfccc56",
            ),
            (
                1,
                "03501e454bf00751f24b1b489aa925215d66af2234e3891c3b21a52bedb3cd711c",
            ),
            (
                0x8000_0002,
                "0357bfe1e341d01c69fe5654309956cbea516822fba8a601743a012a7896ee8dc2",
            ),
            (
                2,
                "02e8445082a72f29b75ca48748a914df60622a609cacfce8ed0e35804560741d29",
            ),
            (
                1_000_000_000,
                "022a471424da5e657499d1ff51cb43c47481a03b1e77f951fe64cec9f5a48f7011",
            ),
        ] {
            node = child(&node, index);
            assert_eq!(public(&node), expected);
        }
    }
}
