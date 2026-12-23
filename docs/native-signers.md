# Hardware wallets

The key of an Arkade wallet can live on a hardware wallet. The app builds every
transaction, and the device signs it. This page is for careful users and for developers
who want to add a device. The code calls a hardware wallet a "signer".

## What works today

- **Device:** a Satochip card with applet 0.16-0.1 or newer. The app refuses older applets,
  because their Schnorr signing has known faults. It also refuses a card with 2FA, or with
  Schnorr signing switched off.
- **Where:** the [native app](native-wallet.md), over NFC on a phone or with a smart card
  reader on a computer. A browser cannot reach a card.
- **Networks:** test networks only. The key path is one for test networks, so there is no
  card wallet on mainnet.
- **Tests:** only with software copies of the card. **We have not tested a physical card.**

## How a payment is signed

1. The app builds the transactions. A payment with N coins is N + 1 transactions with
   2N signatures.
2. It checks them and computes from each transaction itself what has to be signed
   (`prepare.ts`).
3. It names the payment, asks for the PIN and for the device, and hands over the work
   (`link.ts`). If the device slips away, it asks again and goes on where it stopped.
4. It checks every signature against what it asked for.
5. Only when all signatures are there, it puts them into the transactions and sends the
   first one. An error or a cancel before that means that nothing was sent.

The SDK does not know about the device. It gets an ordinary identity (`identity.ts`).

## What the app guards

All rules that protect money are in shared code, so no driver can forget one.

- It signs only taproot script leaves that contain the key of the wallet, only with sighash
  DEFAULT or ALL, and only if every input says which coin it spends. Everything else is an
  error before the device is asked.
- From the answer of a device it takes nothing but the signature of this key. A device that
  changed the transaction is refused. Signatures of others and unknown fields stay as they
  are.
- On a phone nothing is signed without an action of the user. A card that stays in a reader
  is unlocked once. Until it is removed, the app also uses it for work that waits, such as
  the refund of a swap.
- The PIN is in memory only until the action ends. It is never stored or logged. The last
  try is used only after a warning.
- The protocol of a card runs in Rust. The page can open, set up, sign and close, but it
  never sees a command for the card. A hostile script in the page could otherwise use every
  key on the card, or erase it.
- A wallet is saved only after the device proved with samples that it can sign what Arkade
  needs (`pair.ts`). The samples are random hashes, or transactions with coins that do not
  exist. A new card must also hold the key that belongs to the written words.
- The app remembers which card it was paired with. Another one is used only if it holds the
  same key, such as a backup card, and only after the user agreed.

## What you can check, and what you cannot

**A card has no screen.** After the PIN it signs whatever the app sends. It keeps the key
from being copied, but it does not protect you from an app that somebody has changed. You
can check amount and recipient only in the app. Do not leave the card in the reader.

Two more things to know about cards:

- The app cannot tell a genuine card from one that somebody has manipulated. Get it from a
  source that you trust.
- When the app sets up a new card, it makes the recovery words itself. For that moment the
  key is not only on the card.

**A device with a screen shows more, but not everything.** It does not know Arkade:

- It shows the recipient as a Bitcoin address, not as an Arkade address.
- A payment with several coins is several transactions. Some of them pay a whole coin to an
  address that you have never seen.
- A proof that you own coins is not a payment, but it can look like one with a huge fee.

## What a device must be able to do

**A device that signs hashes** needs BIP340 signatures over any 32 bytes, always with the
same key, and without the taproot tweak. The app takes care of the rest.

**A device that reads transactions** needs all of this:

| It has to sign | Needed for |
| --- | --- |
| Leaf `<user> CHECKSIGVERIFY <operator> CHECKSIG` | Every payment |
| Leaf `<delay> CHECKSEQUENCEVERIFY DROP <user> CHECKSIG` | Taking back an expired deposit |
| Leaf `<time> CHECKLOCKTIMEVERIFY DROP <user> CHECKSIGVERIFY <operator> CHECKSIG` | The refund of a swap |
| Leaf `SIZE <32> EQUALVERIFY HASH160 <hash> EQUAL VERIFY <user> CHECKSIGVERIFY <operator> CHECKSIG` | Receiving over Lightning through a swap |
| Transaction version 3 and version 2 | Payments, and ownership proofs |
| Sighash DEFAULT and sighash ALL | Payments, and ownership proofs |
| A first input worth 0 sat | Ownership proofs |
| Outputs worth 0 sat: pay-to-anchor `51024e73` and `OP_RETURN` | Payments, and ownership proofs |
| Outputs that are worth as much as the inputs, so no miner fee | Every payment |

The leaf version is `0xc0`, and the internal key is one that nobody can use (NUMS). A PSBT
from the SDK has no derivation path. If the device needs one, the driver adds it.

A payment can wait for a slow device, because nothing is sent before all signatures are
there. If the price of a swap runs out in the meantime, nothing is sent at all. A batch swap
cannot wait: one late signature makes it fail for everybody in it. So a device that needs a
person for each approval never joins one.

Not needed: key-path spends, MuSig2, `CHECKSIGADD`, `ANYONECANPAY`, BIP-322. ECDSA over a
32-byte hash is optional. Some services use it for their login.

`DROP` rules out many devices. Every Arkade coin has a leaf with it, and
[Miniscript](https://github.com/bitcoin/bips/blob/master/bip-0379.md) has no `DROP`. So a
device that signs only for registered wallet policies cannot describe our coins.

## Write a driver

A driver opens the device and returns raw signatures. Everything else is shared.

1. **Compare the device with the list above.** Read its firmware, not its product page.
2. **Choose the place for its protocol.** Without a screen it belongs into Rust, next to the
   other card in `src-tauri/plugins/smartcard`, whose README lists the commands and errors.
   With a screen, where the user approves on the device, TypeScript over a raw transport is
   fine.
3. **Write one file in `src/lib/signers/drivers/`** that returns a `SignerDriver`. The types
   are in `src/lib/signers/types.ts`. `signs` says what one call gets: one hash (`digest`),
   one PSBT (`transaction`) or the whole job (`bundle`). Another card needs no new file:
   `smartcardDriver()` makes its driver.
4. **Turn the errors of the device into a `SignerError`.** The app acts on its kind. After
   `absent` it asks for the device again. After `locked` it asks for the PIN, or for an
   unlocked device if `pin` is `false`. `cancelled` ends the action without an error. All
   others show their sentence. If the driver knows more than the kind says, it gives its own
   sentence, in every language of the app.
5. **Add the driver to the list** in `drivers/index.ts`. If `transports()` returns nothing on
   a host, the device is not offered there.
6. **Test it against a software copy of the device:** pairing, a payment with two coins, a
   wrong PIN, an abort during `open` and during `sign`, a device that is gone after the first
   signature. `src/test/lib/signers/fakes.ts` has a fake device of each kind.
7. **Try a real device on a test network**, and only then change the table below.

The smallest driver for a card that signs hashes. `card` stands for the code that talks to it:

```ts
import type { SignerDriver } from '../types'
import { card } from './exampleCard'

export const exampleDriver: SignerDriver = {
  id: 'example',
  label: 'Example Card',
  networks: ['mutinynet', 'regtest'],
  signs: 'digest',
  pin: { min: 4, max: 8, digits: true },
  transports: async () => ((await card.reader()) ? [{ id: 'smartcard', approval: 'session', enabled: true }] : []),
  async open({ pin, lastTry, signal }) {
    const session = await card.open({ pin, lastTry, signal })
    return {
      publicKey: session.publicKey,
      capabilities: ['tapscript', 'ownership-proof'],
      sign: ({ slots }, { signal }) => Promise.all(slots.map(({ digest }) => session.schnorr(digest, signal))),
      close: () => session.close().catch(() => undefined),
    }
  },
}
```

A device that gets PSBTs has another `sign`. `signaturesFromPsbts` (`prepare.ts`) takes only
our signatures out of its answers:

```ts
async sign(job, { signal }) {
  const signed: Uint8Array[] = []
  for (const psbt of job.psbts ?? []) signed.push(await session.signPsbt(psbt, signal))
  return signaturesFromPsbts(job, signed, session.publicKey)
}
```

If such a driver also claims `ecdsa`, it gets slots without a `source`. They are hashes and
belong to no PSBT. The driver has to sign them on their own, and gives only the other slots
to `signaturesFromPsbts`.

Every driver must keep these rules:

- Return the key that the device itself reports, with 33 bytes.
- Sign every slot of a call or throw. Signatures have 64 bytes, in the order of the slots.
- End soon after `signal` aborts, and let no late answer reach the next session. `close()`
  never fails, and a second call does no harm.
- Never ask the user anything. Throw the error that makes the app ask.
- With one PIN try left, send no PIN before `lastTry` is set.
- Never store or log a PIN. `driverState` is in backups, so it holds no secret.
- Use `approval: 'session'` only for a device that signs without a person each time.

## Adding a device later

The signing code and the other drivers stay as they are. These parts come with the first
device that needs them:

- **USB or Bluetooth:** a new transport id, with texts that say what to do.
- **QR codes:** one more prompt, and a function in `OpenSigner` that shows a request and
  reads the answer. Opening the camera may pause the app, and that must not end the action.
- **Keys of an encrypted connection:** an entry in the secret store. They must not go into
  the record of the wallet, because that is in backups.
- **A device that cannot be asked for its key:** the driver returns the key of the record. The
  check of every signature is the proof.

## Other devices

This table comes from the source code or the documents of each vendor, in the version that
is named. **We did not run any of these devices, and only Satochip has a driver.**

- **Fits on paper:** the source signs what Arkade needs. Nobody has tried it with this app.
- **Needs other firmware** or **its own app:** the device refuses something that Arkade
  needs. No setting and no driver changes that.
- **Not possible:** it cannot make this kind of signature at all.

| Device | State | Why |
| --- | --- | --- |
| Satochip, applet [0.16-0.1](https://github.com/Toporin/SatochipApplet/releases/tag/v0.16-0.1) or newer | Works, see above | Signs any hash with Schnorr and with ECDSA. |
| Status Keycard, applet [4.0](https://docs.keycard.tech/en/developers/apdu/sign) or newer | Fits on paper | Signs any hash with Schnorr. Applet 3.x cannot, and it cannot be upgraded. Ask which one a shop sells. |
| Keystone 3 Pro [4.0.6](https://github.com/KeystoneHQ/keystone3-firmware/blob/4.0.6/rust/apps/bitcoin/src/transactions/psbt/review.rs) | Fits on paper | Signs our leaves from a PSBT, with one approval for each transaction. Test networks need its Bitcoin-only firmware, which takes them by QR code or SD card and not over USB. |
| Cryptnox [1.6.1](https://docs.cryptnox.com/) | Fits on paper, by documents only | Signs any hash with Schnorr. The source is not public, so only a real card can prove it. |
| Tangem, card firmware 4.45 or newer | Needs an agreement with the vendor | Signs any hash with Schnorr. The licence of its library asks for a contract for commercial use. |
| Specter DIY [1.10.5](https://github.com/cryptoadvance/specter-diy/blob/v1.10.5/src/apps/wallets/manager.py) | Needs a change in the SDK | Signs our leaves, but always with sighash ALL. Payments ask for DEFAULT, and the SDK accepts nothing else. |
| Passport Prime, KeyOS [1.4.1](https://github.com/Foundation-Devices/ngwallet/blob/6b25a551280d430a7070055ebc6124e6965ccb7b/src/psbt.rs) | Needs its own app | Its Bitcoin app refuses taproot scripts. Others can write apps for it, but such an app can [exchange data](https://docs.foundation.xyz/developers/capabilities) only by QR code and file. |
| Ledger, Bitcoin app [2.6.0](https://github.com/LedgerHQ/app-bitcoin/blob/2.6.0/src/common/wallet.c) | Needs its own app | Signs only for wallet policies with extended keys. Our leaves have fixed keys and `DROP`. No command signs a hash with Schnorr. |
| Trezor [2.13.2](https://github.com/trezor/trezor-firmware/blob/core/v2.13.2/core/src/apps/bitcoin/sign_tx/sig_hasher.py) and Model One 1.15.0 | Needs other firmware | Signs taproot only with the key path, never a script leaf. No command signs a hash with Schnorr. |
| Passport Core [2.4.0](https://github.com/Foundation-Devices/passport2/blob/v2.4.0/ports/stm32/boards/Passport/modules/psbt.py) | Needs other firmware | Refuses taproot scripts, version 3 and inputs worth 0 sat. |
| Coldcard [5.6.3, Q 1.5.3](https://github.com/Coldcard/firmware/blob/2026-09-30T2025-v1.5.3Q/shared/psbt.py) and EDGE [6.6.2](https://github.com/Coldcard/firmware/blob/2026-11-17T1902-v6.6.2QX/shared/psbt.py) | Needs other firmware | The normal firmware cannot spend taproot. EDGE signs a leaf only for a registered wallet with extended keys, and ours have fixed keys. |
| Jade [1.0.42](https://github.com/Blockstream/Jade/blob/1.0.42/main/utils/psbt.c) | Needs other firmware | Refuses taproot scripts and inputs worth 0 sat. |
| BitBox02 [9.30.0](https://github.com/BitBoxSwiss/bitbox02-firmware/blob/firmware/v9.30.0/src/rust/bitbox02-rust/src/hww/api/bitcoin/signtx.rs) | Needs other firmware | Refuses version 3 and amounts of 0 sat. Its policies cannot describe our leaves. |
| OneKey Pro [4.21.0](https://github.com/OneKeyHQ/firmware-pro/blob/251a1b762065357059f80f32b28cb502609510d3/core/src/apps/bitcoin/sign_taproot.py) | Needs other firmware | Refuses a transaction without a miner fee. Its Nostr command signs any hash, but it would show a payment as Nostr, so we do not use it. |
| OneKey Classic 1S [3.21.0](https://github.com/OneKeyHQ/firmware-classic1s/blob/be08c78d/legacy/firmware/fsm_msg_coin.h) | Needs other firmware | Signs payments with up to 5 coins, but refuses sighash ALL, so no ownership proof. |
| Krux [26.11.0](https://github.com/selfcustody/krux/blob/v26.11.0/src/krux/psbt.py) | Needs other firmware | Refuses the anchor output of every payment, and `OP_RETURN` outputs. |
| SeedSigner [0.8.8](https://github.com/SeedSigner/seedsigner/blob/0.8.8/src/seedsigner/models/psbt_parser.py) | Needs other firmware | Refuses taproot scripts. |
| Keycard Shell 1.5.4, Cypherock X1 0.6.3345, Frostsnap 0.4.2 | Needs other firmware | Sign taproot only with the key path. |
| NGRAVE ZERO 1.8 | Unknown | The firmware is closed. We found no sign that it can sign taproot scripts. |
| [Tapsigner](https://github.com/coinkite/coinkite-tap-proto/blob/master/docs/protocol.md), Bitkey | Not possible | Sign with ECDSA only. |
| SeedKeeper | Not possible | Stores secrets and signs nothing. It can hold a backup of the words. |
| YubiKey, Secure Enclave, StrongBox | Not possible | No Schnorr signatures with Bitcoin keys. |
| Nostr signers (NIP-46, NIP-55) | Not possible | They sign Nostr events and compute the hash themselves. |

Any Bitcoin wallet, also one from this table, can pay into an Arkade wallet and receive from
it. It then protects the coins at its own addresses, not those on Arkade.
