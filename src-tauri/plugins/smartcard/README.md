# Smartcard plugin

The wallet signs with a Satochip card through this plugin: with a smart card reader on computers,
with NFC on phones. The page asks for a signature and gets one. It cannot send a command to a card,
and it cannot name an application, a key slot or another key path.

## What it does

- `src/satochip.rs` speaks with the card application Satochip from version 0.16-0.1 on. Every reply
  counts as untrusted: the plugin checks each size, each point and each signature.
- `src/session.rs` holds one session at a time. A new one ends the old one, and `close` settles
  within three seconds, also while `open` still waits for a card.
- `setup` puts a PIN, a recovery code and a seed on a new card. When the card was lost in between,
  the same call goes on with the same card. The hashes that this needs stay in memory only.
- PIN, recovery code, seed and the keys of a session are wiped from the memory of the plugin. It
  logs nothing. The copies in the page, in the message from the page and inside the crypto libraries
  cannot be wiped from here.

## What it refuses

- Cards older than 0.16-0.1, cards with a second factor, and cards whose Schnorr or Nostr policy is
  switched off. The Nostr policy guards the key copy that every Arkade signature needs.
- Another card than the one that the page expects, before a PIN is sent.
- A PIN when only one try is left, unless the page asks for the last try.
- `setup` on a card that already holds other keys.

A card proves only that it holds its identity key. A fake card that the user connects first cannot
be recognised here.

## Commands of the page

Only the bundled page in the window `main` may call them. Binary data is lower-case hex. The page
makes the id of a session, a new one for every `open` and `setup`, so it can also close a session
whose `open` still waits.

| Command     | Arguments                                                                                    | Result                                                    |
| ----------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `available` |                                                                                              | `{ transport: 'nfc' \| 'smartcard' \| null, enabled }`    |
| `open`      | `session`, `card`, `path`, `pin?`, `lastTry?`, `expectedIdentity?`, `message`, `timeoutMs`   | `{ publicKey, identity, version }`                        |
| `setup`     | `session`, `card`, `path`, `pin`, `recoveryCode`, `seed`, `lastTry?`, `message`, `timeoutMs` | the same and `keptCode`: the card keeps its recovery code |
| `sign`      | `session`, `algorithm: 'schnorr' \| 'ecdsa'`, `digest`, `message?`                           | `{ signature }`: 64 bytes, ECDSA with a low s             |
| `close`     | `session`, `message?`, `success?`                                                            | nothing, also when the session is unknown or closed       |

`card` is `satochip` and `path` is `m/86'/1'/0'/0/0`. `timeoutMs` counts until a card is connected.
After that the card has 10 seconds for each of its commands. A rejected `sign` lets go of
the card, so the page has to open a new session. The page calls `close` also after a rejected `open`
or `setup`, because a phone keeps its NFC sheet until then.

A rejection is `CODE` or `CODE: detail`:

| Code                       | Meaning                                                              |
| -------------------------- | -------------------------------------------------------------------- |
| `USER_CANCELLED`           | the user closed the NFC sheet, or the session was closed             |
| `ABSENT`                   | no card came in time, or the card is gone                            |
| `UNAVAILABLE`, `DISABLED`  | the phone has no NFC; NFC or the reader service is off               |
| `BUSY`                     | another program holds the card                                       |
| `MULTIPLE`                 | two cards with the application                                       |
| `OTHER_CARD`               | not the card of `expectedIdentity`, no PIN was sent                  |
| `LOCKED: n`                | no PIN was given, or only one try is left; no PIN was sent           |
| `WRONG_PIN: n`, `BLOCKED`  | the card refused the PIN, with the tries that are left; none is left |
| `EMPTY`, `NOT_EMPTY`       | `open` found no keys; `setup` found keys of somebody else            |
| `OLD_APPLET`, `TWO_FACTOR` | the application is too old; it asks for a second factor              |
| `SCHNORR_OFF`, `NFC_OFF`   | the card is set to refuse what the wallet needs                      |
| `BAD_RESPONSE`             | a reply that cannot be right                                         |
| `FAILED: detail`           | everything else                                                      |

The session also ends when the page starts to load again and when the window closes.

## Phones

Kotlin (`io.arkade.smartcard.SmartcardPlugin`) and Swift (`init_plugin_smartcard`) only connect to a
card and move bytes. They never log commands or replies. Android uses foreground reader mode with
optional NFC. The generated manifest has no intent filter for cards. On iPhone, the Core NFC sheet
shows the messages from the wallet. The simulator reports no NFC support.

The host targets Android 10 and iOS 15 or newer. An iPhone build needs the NFC Tag Reading
capability on the App ID and a matching provisioning profile. Run `pnpm native:ios:prepare`
after generating the project. Its `--check` option verifies the reader purpose text, the
Satochip application ID (`5361746F43686970`) and the `TAG` entitlement without rewriting files.
If you maintain an existing Xcode project, also check that it links CoreNFC.

Rust calls these methods. The page cannot, because no permission names them.

| Method       | Arguments                                   | Result                                                         |
| ------------ | ------------------------------------------- | -------------------------------------------------------------- |
| `nfcStatus`  |                                             | `{ supported, enabled }`, two booleans                         |
| `connect`    | `application` (hex), `message`, `timeoutMs` | `{ reply }`: the answer to SELECT, hex with its status word    |
| `transmit`   | `command` (hex)                             | `{ reply }`: hex with its status word                          |
| `show`       | `message`                                   | nothing. Changes the text of the NFC sheet                     |
| `disconnect` | `message` or null, `success`                | nothing. The sheet ends with the text as a success or an error |

They reject with the codes `USER_CANCELLED`, `ABSENT`, `UNAVAILABLE`, `DISABLED`, `BUSY`, `MULTIPLE`
and `FAILED`. A detail must not repeat a command or a reply. Android has no sheet and ignores the
texts.

- `connect` sends `00 A4 04 00 <size> <application>` to each card. `9000` settles it at once. After
  another answer it leaves the card and waits for the next one. When the time is over it settles
  with the last such answer, or rejects with `ABSENT` when no card came. An iPhone selects the
  application itself, so Swift compares `initialSelectedAID` and answers `9000`.
- `timeoutMs` stops to count when a card is found. Rust gives up 15 seconds after it.
- `transmit` sends a command once, never twice. Rust waits 10 seconds for the reply, so `IsoDep` gets
  the same limit before the first command.
- `disconnect` works at any time and settles within 3 seconds. A `connect` or `transmit` that still
  waits settles too. A new `connect` ends an older one.
- After a rejected `connect` no card stays connected and the reader mode of Android ends. The sheet
  of an iPhone stays until `disconnect`, which brings the text for the user.
- After the user closed the sheet `transmit` rejects with `USER_CANCELLED` until the next `connect`.
  After a lost card, a time limit of the system or the end of the activity it rejects with `ABSENT`.

## Readers of a computer

Windows and macOS have PC/SC. On Linux the plugin loads `libpcsclite.so.1` when it needs it, so the
app starts without it. The user needs `pcscd`, which the Debian package recommends. Without the
library or the service `available` answers `enabled: false`. Windows runs its service only while a
reader is plugged in, so `enabled` can change at any time.

Other cards stay as they are: each one is asked once, over a shared connection, for the Satochip
application. Only the card that has it is taken for this app alone, and it is reset at the end.

## Tests

After `pnpm native:android:init` and the debug APK build, run
`./gradlew --no-daemon :tauri-plugin-smartcard:testDebugUnitTest` in `src-tauri/gen/android`.
The tests use fake tags and a controlled clock.

Run `bash src-tauri/plugins/smartcard/ios/scripts/test-state.sh` from the repository root with
Swift 5.7 or newer. It tests session state without an iPhone or the iOS SDK. The simulator and
device builds compile the bridge. Only real hardware can verify reading and signing with a card.

`cargo test -p tauri-plugin-smartcard` needs neither a reader nor a card. The card of the tests is
`src/fake.rs`.

One more test goes through the real `pcscd` with virtual readers. It is ignored by default:

```bash
sudo apt-get install pcscd vsmartcard-vpcd
sudo systemctl stop pcscd.socket pcscd.service
sudo pcscd --foreground $(pcscd --help | grep -o -- --disable-polkit) &
until grep -q :8C7B /proc/net/tcp; do sleep 1; done
cargo test -p tauri-plugin-smartcard -- --ignored a_card_works_through_the_real_service
```

Newer versions of the service answer only to users who sit at the computer, unless they get
`--disable-polkit`. The version of Ubuntu 22.04 knows neither the rule nor the option. The virtual
readers listen on the ports 35963 and 35964 and take a card from anybody, so stop this service when
the test is done.

## Licence and origin

The native frontend build bundles the original `LICENSE` and `NOTICE` from this
directory under `licenses/smartcard/` in each app.

The plugin has the Apache License 2.0, see [LICENSE](LICENSE). The protocol is adapted from
Satochip-Java, see [NOTICE](NOTICE). The application on the card has another licence (AGPL-3.0), and
no source of it is in here.
