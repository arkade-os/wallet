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

## Readers of a computer

Windows and macOS have PC/SC. On Linux the plugin loads `libpcsclite.so.1` when it needs it, so the
app starts without it. The user needs `pcscd`, which the Debian package recommends.

Other cards stay as they are: each one is asked once, over a shared connection, for the Satochip
application. Only the card that has it is taken for this app alone, and it is reset at the end.

## Tests

`cargo test -p tauri-plugin-smartcard` needs neither a reader nor a card. The card of the tests is
`src/fake.rs`.

One more test goes through the real `pcscd` with virtual readers. It is ignored by default:

```bash
sudo apt-get install pcscd vsmartcard-vpcd
sudo systemctl stop pcscd.socket pcscd.service
sudo pcscd --foreground --disable-polkit &
until grep -q :8C7B /proc/net/tcp; do sleep 1; done
cargo test -p tauri-plugin-smartcard -- --ignored a_card_works_through_the_real_service
```

Without `--disable-polkit` the service answers only to users who sit at the computer. The virtual
readers listen on the ports 35963 and 35964 and take a card from anybody, so stop this service when
the test is done.

## Licence and origin

The plugin has the Apache License 2.0, see [LICENSE](LICENSE). The protocol is adapted from
Satochip-Java, see [NOTICE](NOTICE). The application on the card has another licence (AGPL-3.0), and
no source of it is in here.
