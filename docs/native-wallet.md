# Native wallet

Tauri bundles the existing wallet frontend. Send, receive, swaps, assets, coin
control and settings use the same React screens and SDK wallet as the browser app.
Native adapters provide protected credentials, SQLite, camera scanning, sharing,
clipboard, notifications and operating-system lifecycle/link handling.

The wallet and swap extension resolve one published `@arkade-os/sdk` instance. Rebuild
the bundled app to distribute frontend updates; remote pages do not receive native
wallet capabilities.

## Software wallets and storage

Create or import a static or HD wallet through the existing onboarding screens. The key can
also live on a hardware wallet, see [Hardware wallets](native-signers.md).
A fresh native profile uses the operator of the build, or Mutinynet if the build names
none; existing profiles keep their operator and mode. An unsupported saved signer profile
blocks onboarding with its data preserved, rather than being replaced by a new software
wallet.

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
a database, so none writes into another's transaction. Each connection enforces
foreign keys regardless of SQLite's build defaults. A page reload rolls back a
transaction that the page left open. Swap/LNURL repositories retain IndexedDB and join
encrypted backups.

## Native interactions

Android/iOS use the Tauri scanner with the wallet overlay, runtime camera permission,
cancel and retry. Desktop/browser scanning keeps the existing implementation. Cancel
and Android Back discard late scan results, including delayed permission callbacks.
If a scan takes too long, the screen suggests pasting the request.
Back follows wallet navigation and payment-request handoff.

A copied recovery phrase or private key is marked as sensitive, so clipboard history
and cloud sync skip it. The app removes it after a minute if it is still there.

Cold/warm bitcoin, lightning, arkade and web+arkade links enter the existing
confirmation flow. Desktop uses Tauri deep-link/single-instance support. OS handler
association requires installation/desktop integration; raw binaries do not register
themselves as defaults. HTTPS App Links/Universal Links need a domain association.
Notes and vouchers open their review pages once the wallet is unlocked. Requests wait
behind an active request or sheet and require **Open request**. The app keeps the latest
eight waiting links in memory and shows a warning if an older link was dropped. Handoffs
are held in memory and are not durable across process/document loss. The app takes each
link once, so a page reload does not open it again. On iOS, `window.open` forwards
only absolute HTTP and HTTPS links to the host. The host opens HTTPS pages and
local HTTP pages (localhost, 127.0.0.1 or ::1) in the system browser. A link never
authorizes payment.

From `arkade` and `web+arkade` links the app accepts only `send` and `connect`.

Android WorkManager schedules opt-in reminders using public expiry dates and localized
messages. The wallet excludes coins covered by an active Executor renewal watch until
half the renewal window remains. The first reminder is three days before expiry or
halfway through a shorter remaining lifetime. When reminders would overlap, only the
last-day reminder is scheduled. Android may delay delivery. The worker never opens
the vault or signs transactions.

Desktop notifications need an open app. Windows requires installation and Linux needs
a desktop notification service. Notifications stay off on iOS because the native
notification plugin can crash on a tap after the app restarts.

## Backup and restore

Export an encrypted state backup from native wallet settings. Preserve its password,
the original wallet password and recovery phrase. A phrase alone does not reconstruct
unfinished swap records and their recovery information, contacts or Arkade Cash
vouchers. The export drains and pauses payments and closes the wallet runtime, so that
nothing changes while it collects the data. Afterwards, also after a cancel or an error,
the wallet opens again without an unlock. A wallet without a password can be exported too.

An empty profile restores through **Restore wallet → Restore encrypted wallet
backup**. A backup stores SQLite table definitions and rows. On first use after
restore, the SDK upgrades the tables and rebuilds the indexes, including the unique
intent index. The current SDK uses no triggers. Before adding triggers or indexes
outside repository initialization, update the restore path and its tests.

An interrupted import blocks startup until you finish it with the same file or
discard it. Discarding removes the imported data and keeps any key that was already
in the vault.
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
| Android | Keystore | `pnpm native:android:init`, then `pnpm native:android:build --debug --apk --target aarch64` |
| iOS | Keychain | `pnpm native:ios:init`, then `pnpm native:ios:build` |

The minimum versions are Android 10, iOS 15 and macOS 11. A build without `--debug` needs
the operator URL. See [Deployment values](#deployment-values).

On a new iOS project, `pnpm native:ios:init` copies the privacy manifest and Spanish
and Portuguese camera and NFC prompts into `gen/apple/Sources` before XcodeGen runs. For an
existing project, copy any missing files from `src-tauri/ios/resources` into that
folder and add them to the app target's Copy Bundle Resources phase in Xcode.
`pnpm native:ios:prepare --check` verifies the manifest's resource entry and the
[Apple API reasons](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitypereasons)
for local SQLite files, user-selected backups and elapsed time.

`rust-toolchain.toml` pins the Rust compiler, and rustup installs it on the first use.
CI refuses a `Cargo.lock` that does not match, Rust code that is not formatted or has
Clippy warnings, and crates with a known vulnerability. Clippy runs on the desktop systems,
so it does not see code that is only for Android or iOS.

The Linux packages are built on Ubuntu 22.04. They need glibc 2.35 or newer and the 4.1 API
of WebKitGTK, which Debian 12 also has.

Shared Android preparation/build scripts live in `src-tauri/android/`. Linux needs
an unlocked Secret Service/default collection and a desktop file portal for backup
dialogs. Apple builds need macOS/Xcode. Native access remains restricted to the local
main window, with remote frames blocked.

Run `pnpm test:unit`, `pnpm exec tsc --noEmit`, `pnpm test:native` and
`pnpm test:native:platforms`, plus web/native frontend and matching host builds.

Native CI builds the packages of every platform. It also runs:

- the Rust tests on Linux, macOS and Windows
- the Android wallet and smart card plugin tests and the Swift NFC session tests
- four unsigned Android release builds with code shrinking. CI verifies the native
  architecture, stripped symbols and both plugin classes in each APK.
- on an iOS simulator, Keychain and policy tests in a signed test host, app startup,
  a payment link with the app running and a cold launch for each registered scheme

The iOS job builds its tests before booting the simulator. The link checks keep the
first process ID seen after each launch and fail if the app stops or restarts.

### Not verified on real devices

Nobody has tested the current version on a physical phone. Check on real devices:

- the camera and its permission prompt
- Satochip NFC discovery, cancellation and reconnection on Android and iOS. The
  iPhone build needs NFC Tag Reading in the provisioning profile.
- the Keystore and the Keychain while the phone is locked, and after a restart
- Android reminders while the phone saves power
- payment links from other apps, with the wallet closed and open
- pause and resume, the share sheet and the file pickers
- an update of an installed app
- payments with real money

CI does not run the Android tests that need a device (`androidTest`). Its iOS simulator has
the newest iOS version, so no job runs the app on Android 10 or iOS 15.

## Deployment values

A build contains its deployment values, and nothing can change them later. The names are
the `VITE_` names from the main [`README.md`](../README.md). `pnpm native:frontend` prints
the names that have no value.

| Name | Without a value |
| --- | --- |
| `VITE_OPERATOR_URL` | A release build stops. A debug build uses Mutinynet. |
| `VITE_LNURL_SERVER` | The wallet has no Lightning address. |
| `VITE_LNURL_DOMAIN` | The host of `VITE_LNURL_SERVER` is the domain. |
| `VITE_VERIFIED_ASSETS_URL` | No asset is marked as verified. |
| `VITE_SENTRY_DSN` | The app sends no crash reports. |
| `VITE_NOSTR_RELAY_URL` | The default relays are used. |
| `VITE_EXECUTOR_URL` | The Executor of the network is used. |
| `VITE_EXECUTOR_ENABLED` | The Executor is on. |

For local builds, put the values into `.env.production.local`, which git ignores. CI reads
repository variables with the same names. A pull request from a fork cannot read them, so
CI uses Mutinynet when there is no operator. Everybody can read the values in the app, so
never put a secret there.

With a DSN, packaged production builds can send crash reports on all platforms.
Payment verification selects the service for the wallet’s network.
When both Chatwoot variables are configured with an HTTPS address, support opens
in the system browser without sending wallet information. A failed link shows an
error in the app. The log export shares CSV text on mobile and copies it on desktop.

## CI binary downloads

The **Native platforms** Actions workflow builds on pushes to `master`, on pull requests
that change native files, and on manual runs. `scripts/native-changes.mjs` lists the native
files. Changes that touch only web code skip the native builds; the normal CI still checks
the types and the native scripts and builds the native frontend for every pull request.
The last job, **Native gate**, always reports. It fails when a build failed and passes when
all builds were skipped.

Download packages from the workflow run's **Artifacts** section. Use only runs of
`arkade-os/wallet` that a push to `master` started. Their page says **Triggered via push**. A
pull request contains code that is not reviewed yet. It can also change this workflow and
upload anything under the names below, even from a fork.

Artifacts are retained for 14 days and include `SOURCE.json` and `SHA256SUMS` for the
packaged files. In `SOURCE.json`, `head` is the commit of the branch. `commit` is the tree
that was built: for a pull request, a temporary merge with the base branch. The app shows
the branch commit in its About screen. All packages take their version from `package.json`.

| Artifact | Packages |
| --- | --- |
| `Arkade-windows-x64` | NSIS installer and MSI |
| `Arkade-linux-x64` | DEB and archived AppImage |
| `Arkade-macos-arm64`, `Arkade-macos-x64` | DMG and archived app bundle |
| `Arkade-android-universal-debug` | Debug APK covering ARM64, ARMv7, x86 and x86_64 |
| `Arkade-android-{arm64,armv7,i686,x86_64}-release` | One unsigned APK per architecture |
| `Arkade-ios-simulator` | Archived simulator app |
| `Arkade-ios-unsigned` | Unsigned device IPA |

App bundles and AppImages are archived before upload to preserve executable modes
and symlinks. Every requested package format must exist for upload to succeed.
Desktop packages are unsigned; the IPA needs signing/provisioning before installation.
These jobs upload CI artifacts without publishing a release or configuring distribution
credentials.

To reproduce the ARM64 release locally, set the build operator, then use
`pnpm native:android:build --apk --split-per-abi --ci --target aarch64 -- --locked`.
CI also sets the Cargo release profile to strip symbols, use LTO, optimize for size
and use one codegen unit. Each release APK needs a trusted signature before installation.

The universal Android package is a debug build of more than 500 MB. Over USB debugging, a computer can
read the data of a debug app. Every CI run signs with a new debug key, and Android refuses
an update with another key. Before you install a newer package, export an encrypted backup
and write down the recovery phrase. Then uninstall the old app, which deletes the wallet.

## Before the first public release

The owners of the project must decide these points:

- **App identifier.** `io.arkade.wallet.test` is a test name. The data folder and the vault
  entries use it, so an app with another identifier starts empty.
- **Page origin.** Web storage belongs to the page address. Windows and Android use
  `http://tauri.localhost`. The Tauri option `useHttpsScheme` changes it to `https`, and the
  app then no longer finds its old data.
- **Signing keys.** Windows, macOS, iOS and Android each need their own key. Android accepts
  an update only with the key of the installed app. A stable key for the Android test
  packages would make updates possible. Never commit a key: with it, anybody can build an
  update that reads the wallet data.
- **Update channel.** The app has no updater. Without a store, a user gets a fix only by
  installing a new package.
- **Required checks.** Require only **Native gate**, never a single build job: the names of
  the build jobs change with the list of platforms. A pull request that has no run of this
  workflow yet reports the gate after its next push.
- **Workflows from forks.** By default, GitHub asks for approval only for first-time
  contributors. After one merged pull request, anybody can run a changed workflow here and
  upload packages. In the Actions settings, choose **Require approval for all external
  contributors**.
- **Operator and network.** Set the repository variables from
  [Deployment values](#deployment-values). `VITE_OPERATOR_URL` also decides the network of a
  new wallet. Without it, CI builds a Mutinynet app.

## Mobile privacy and recovery

System sheets hide typed secrets without stopping payments. Leaving the app suspends
the wallet. iOS keeps wallet copies on the device. Android asks the system to hide
previews for every wallet copy. Only sensitive copies get a one-minute expiry timer.
On Android the wallet checks that the original copy is still there before clearing it
and retries on focus if the system blocked clipboard access. This cannot clear copies
saved by a keyboard or another app.

Android reads an exported backup back before reporting success. If saving fails,
choose a new file and keep the last known good backup. Closing the app mid-export can
leave an incomplete document.
