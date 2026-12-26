# Arkade native host

This Tauri host embeds the existing wallet's production build and published SDK.
Wallet screens, routing, swaps and activity remain in the shared React application.
The host provides protected credentials, SQLite repositories, QR scanning, backups,
payment links, notifications, signatures of smart cards and platform lifecycle events to
the bundled main window.

## Windows

Install Rust's MSVC toolchain, the Microsoft C++ build tools and the repository's
Node/pnpm versions. The installed application does not require Python or Node.

```powershell
pnpm install --frozen-lockfile
pnpm native:dev
```

`pnpm native:build` builds the shared wallet frontend and packages an NSIS installer.
On every platform, a build without `--debug` needs the operator URL. See
[Deployment values](../docs/native-wallet.md#deployment-values).

## Android

Install the Android SDK/NDK required by Tauri. Run `pnpm native:android:init` once to
generate and prepare the local Android project, then `pnpm native:android` or
`pnpm native:android:build --debug --apk --target aarch64`.

Shared preparation and packaging scripts live in `android/`. They configure SDK 36,
AndroidX, optional camera support, notification permission, payment links and OS backup
exclusions. Existing Android project changes are retained and incompatible templates
fail before building. Camera permission is requested through the normal runtime prompt.

On Windows without symbolic-link privileges, the packaging script handles only Tauri's
specific failure after a successful Rust debug build. It verifies the reported library
path and checksum before copying that library into the generated app and packaging it.
Other failures remain errors; no Windows policy is changed.

## Linux, macOS and iOS

Build on the matching desktop OS using `pnpm native:linux:build` or
`pnpm native:macos:build`. Linux requires Tauri's WebKitGTK prerequisites, a Secret
Service provider for protected credentials, and XDG Desktop Portal with a GTK/KDE
backend for backup pickers. Smart card readers need `pcscd`. The Debian package
recommends those runtime services.
macOS uses the system Keychain and requires Xcode tools.

The macOS commands and the `init` commands for Android and iOS generate their icons
from `public/arkade-icon-512.png`. The generated files stay in the ignored directories
`src-tauri/icons/` and `src-tauri/gen/`.

On macOS with Xcode, `pnpm native:ios:init` generates and prepares the iOS project.
`pnpm native:ios:prepare --check` verifies metadata without rewriting it, and
`pnpm native:ios:build` builds it. See [ios/README.md](ios/README.md) for the signed
simulator host used by real Keychain tests and the separate distribution-signing gate.

## Boundaries

Only the `main` window may call native commands, and only while it shows the bundled
page. The files in `capabilities/` name every command that a platform grants, and the
host cancels a navigation to any other origin. Remote frames are blocked, and external
HTTPS links and the DFX purchase flow open the system browser. The host marker is
restricted to the main local frame.

Commands of the `wallet` plugin reject with `CODE` or `CODE: detail`. The detail is for
the log and must not repeat arguments; the frontend shows its own translated text. The
codes are `USER_CANCELLED`, `BUSY`, `INVALID_FILE`, `WRITE_FAILED`, `KEY_LOST`,
`VAULT_LOCKED` and `UNAVAILABLE`. `wallet-sql` uses `NOT_EMPTY` and `INVALID_BACKUP` in
the same way. The `smartcard` plugin has [its own README](plugins/smartcard/README.md).

Software credentials use the platform credential vault, with no plaintext fallback.
Android OS backups exclude wallet data; recovery uses the explicit encrypted export
flow. Background reminders store public expiry deadlines and do not sign transactions.

Run `pnpm test:native`, `pnpm test:native:platforms` and
`cargo test --manifest-path src-tauri/Cargo.toml --workspace --locked` for host checks.
The Rust build embeds `dist`, so run `pnpm native:frontend` before `cargo test`.
Build and simulator results do not establish installed-app, camera, OS association or
distribution-signing behavior on a physical device.
