# Native wallet

Tauri bundles the existing wallet frontend. Send, receive, swaps, assets, coin
control and settings use the same React screens and SDK wallet as the browser app.
Native adapters provide protected credentials, SQLite, camera scanning, sharing,
clipboard, notifications and operating-system lifecycle/link handling.

The wallet and swap extension resolve one published `@arkade-os/sdk` instance. Rebuild
the bundled app to distribute frontend updates; remote pages do not receive native
wallet capabilities.

## Software wallets and storage

Create or import a static or HD wallet through the existing onboarding screens.
A fresh native profile defaults to Mutinynet; existing profiles keep their server
and mode. An unsupported saved signer profile blocks onboarding with its data
preserved, rather than being replaced by a new software wallet.

Browser wallets retain `ServiceWorkerWallet`. Tauri uses `ForegroundWallet` around
the same SDK wallet. Clearing the runtime disposes subscriptions without deleting
repositories. Only one runtime is open at a time: a start, a backup export and a wipe
wait until the running one has closed. A start that fails closes what it opened and
returns to the unlock screen. If the first start of a wallet fails, its key leaves the vault
again, and so do the rows of a newly created wallet. A reset wipes the databases before the
wallet record, so an interrupted one can be repeated; if it fails, the wallet opens again.
Backgrounding pauses the payment driver; foreground return can resume it.

Both runtimes and the swap client read the chain through the SDK's Electrum servers. The
native app uses one connection for everything, tries it again after a start without a
network, and shares one watch per address, because Electrum lets a second watch replace
the first.

The screens read the database, as in the browser app, so the wallet also opens and shows
its coins and history while the operator or the chain is away. Two things then wait for
the chain: the rows of on-chain deposits, and the balance, which is unknown until the
chain has answered once. Whatever spends asks the operator for the coins.

Password-encrypted credentials receive an additional Android Keystore, Windows
Credential Manager, macOS Keychain or Linux Secret Service layer. iOS items are
non-synchronizing, device-only and accessible while unlocked. Startup fails closed
when the OS vault is unavailable, with no fallback to browser secret storage. Unlock
the device/keyring and retry; the error screen preserves wallet data. Passkey wallets
and biometric unlock are browser features and are not offered here.

The vault can outlive the rest of the app, as on iOS after a new installation. The start
screen then offers to open the wallet of that key, to restore a backup of it, or to remove
the key. The app never replaces or removes such a key on its own, because it can be the
last copy. Opening works like a restore from the recovery phrase, with the default operator.
If the key is permanently lost, retry or confirm removal of the local wallet data before
restoring from a recovery phrase or an encrypted backup. Keep in mind that a phrase alone
cannot recover the keys of saved vouchers or interrupted payments. A locked or temporarily
unavailable vault offers only a retry.

Core wallet, contract, intent and virtual-transaction state uses the SDK's SQLite
repositories, one database per wallet and network. The SDK queues all repositories of
a database, so none writes into another's transaction. A page reload rolls back a
transaction that the page left open. Swap/LNURL repositories retain IndexedDB and join
encrypted backups.

## Native interactions

Android/iOS use the Tauri scanner with the wallet overlay, runtime camera permission,
cancel and retry. Desktop/browser scanning keeps the existing implementation. Cancel
and Android Back discard late scan results, including delayed permission callbacks.
Back follows wallet navigation and payment-request handoff.

A copied recovery phrase or private key is marked as sensitive, so clipboard history
and cloud sync skip it. The app removes it after a minute if it is still there.

Cold/warm bitcoin, lightning, arkade and web+arkade links enter the existing
confirmation flow. Desktop uses Tauri deep-link/single-instance support. OS handler
association requires installation/desktop integration; raw binaries do not register
themselves as defaults. HTTPS App Links/Universal Links need a domain association.
Requests wait behind an active request/sheet and require **Open request**. Handoffs
are held in memory and are not durable across process/document loss. The app takes each
link once, so a page reload does not open it again. External pages open outside the
privileged WebView; a link never authorizes payment.

Android WorkManager schedules opt-in expiry reminders from public deadlines only;
it never signs, renews or claims swaps. Doze/OS scheduling may delay reminders.
iOS/desktop notifications require an open app; background expiry reminders are not
implemented there. Windows notification delivery requires an installed app, and
Linux needs a desktop notification service.

## Backup and restore

Export an encrypted state backup from native wallet settings. Preserve its password,
the original wallet password and recovery phrase. A phrase alone does not reconstruct
unfinished swap records and their recovery information, contacts or Arkade Cash
vouchers. The export drains and pauses payments and closes the wallet runtime, so that
nothing changes while it collects the data. Afterwards, also after a cancel or an error,
the wallet opens again without an unlock. A wallet without a password can be exported too.

An empty profile restores through **Restore wallet → Restore encrypted wallet
backup**. The SQLite part records its own table definitions, so a backup of an older
app version still restores and the SDK then upgrades it. An interrupted import blocks
startup until you finish it with the same file or discard it. Discarding erases what the
import wrote to the device; a key that was in the vault before stays.
Back closes an idle password sheet; submitted imports keep ownership until finished.
Unsubmitted password fields clear on backgrounding; submitted operations continue
with their confirmed password. Signer-bearing backups are not software-wallet backups.

Android system backup/device transfer exclude app data and Keystore ciphertext.
iOS excludes wallet directories from system backup; device-only Keychain items do
not transfer. Keep the encrypted export yourself.

## Builds and validation

Use the matching OS/architecture. See [`src-tauri/README.md`](../src-tauri/README.md).

| Platform | OS vault | Build |
| --- | --- | --- |
| Windows | Credential Manager | `pnpm native:build` |
| Linux | Secret Service | `pnpm native:linux:build` |
| macOS | Keychain | `pnpm native:macos:build` |
| Android | Keystore | `pnpm native:android:init`, then `pnpm native:android:build` |
| iOS 14+ | Keychain | `pnpm native:ios:init`, then `pnpm native:ios:build` |

Shared Android preparation/build scripts live in `src-tauri/android/`. Linux needs
an unlocked Secret Service/default collection and a desktop file portal for backup
dialogs. Apple builds need macOS/Xcode. Native access remains restricted to the local
main window, with remote frames blocked.

Run `pnpm test:unit`, `pnpm exec tsc --noEmit`, `pnpm test:native` and
`pnpm test:native:platforms`, plus web/native frontend and matching host builds.
Native CI covers Linux/macOS builds and iOS compilation/simulator tests, including
real Keychain calls in a signed simulator test host. Physical-device camera/lifecycle,
installed OS associations, distribution signing and funded native payments need
separate release validation.

## CI binary downloads

The **Native platforms** Actions workflow builds on pushes, pull requests and manual
runs. Push/PR runs for the same source branch share a concurrency group, so only the
newest build continues. Download packages from the workflow run's **Artifacts** section.
Artifacts are retained for 14 days and include `SOURCE.json` with the actual build
commit and `SHA256SUMS` for the packaged files.

| Artifact | Packages |
| --- | --- |
| `Arkade-windows-x64` | NSIS installer and MSI |
| `Arkade-linux-x64` | DEB and archived AppImage |
| `Arkade-macos-arm64`, `Arkade-macos-x64` | DMG and archived app bundle |
| `Arkade-android-universal-debug` | Debug APK covering ARM64, ARMv7, x86 and x86_64 |
| `Arkade-ios-simulator` | Archived simulator app |
| `Arkade-ios-unsigned` | Unsigned device IPA |

App bundles and AppImages are archived before upload to preserve executable modes
and symlinks. Every requested package format must exist for upload to succeed.
Desktop packages are unsigned; the IPA needs signing/provisioning before installation.
Android APKs use the runner's debug key, so updates over earlier installations are
not guaranteed. These jobs upload CI artifacts without publishing a release or
configuring distribution credentials.
