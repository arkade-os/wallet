# 👾 Arkade Wallet

Arkade Wallet is the entry-point to the Arkade ecosystem—a self-custodial Bitcoin wallet delivered as a lightweight Progressive Web App (installable on mobile or desktop in seconds, no app-store gatekeepers). Built around the open-source ARK protocol, it speaks natively to any [arkd](https://github.com/arkade-os/arkd) instance, letting you create, send, and receive Virtual Transaction Outputs (VTXOs) for instant, off-chain pre-confirmations and batched, fee-efficient on-chain settlement.

## Screenshots

<!-- Using a table for more consistent layout -->
<table>
  <tr>
    <td width="50%" align="center">
      <img src="./mockup/new-wallet.png" alt="New Wallet" width="250">
    </td>
    <td width="50%" align="center">
      <img src="./mockup/home-arkade-wallet.png" alt="Home Screen" width="250">
    </td>
  </tr>
</table>

## Operator outages

A wallet that has previously loaded on this browser can unlock and show its last synced balance and activity during a temporary Arkade operator outage. Settings and local backup controls remain accessible. The wallet checks for reconnection and resumes operator-dependent actions when the service returns. First-time setup requires a reachable operator.

## Recovering an asset mint

Minting with a new control asset requires two separate issuances. The wallet saves a local recovery record before
submitting each one and imports the control asset as soon as its issuance is known. If the control asset is not yet
spendable, the wait ends after 60 seconds; return to the mint screen and resume the original mint without issuing
another control asset. This flow requires Web Locks support and a secure browser context.

If an issuance's outcome is unknown (for example, the browser closed while submitting it), the wallet cannot
determine safely whether retrying would create a duplicate. Check wallet activity and contact support before
discarding the recovery record. Discarding it or clearing browser storage can make a later mint incur another fee.
Recovery records are stored in this browser, not in the Nostr backup; use the same wallet and operator to resume.

## Environment Variables

| Variable                      | Description                                                         | Example Value                                                                        |
| ----------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `VITE_OPERATOR_URL`           | Override the default operator URL (`VITE_ARK_SERVER` still works)   | `VITE_OPERATOR_URL=http://localhost:7070`                                            |
| `VITE_APP_VERSION`            | App version string shown in support diagnostics                     | `VITE_APP_VERSION=1.2.3`                                                             |
| `VITE_CHATWOOT_WEBSITE_TOKEN` | ChatWoot website token for customer support integration             | `VITE_CHATWOOT_WEBSITE_TOKEN=your-token`                                             |
| `VITE_CHATWOOT_BASE_URL`      | ChatWoot server base URL for customer support integration           | `VITE_CHATWOOT_BASE_URL=https://app.chatwoot.com`                                    |
| `VITE_EXECUTOR_ENABLED`       | Set to `false` to turn the Executor off (no in-app setting)         | `VITE_EXECUTOR_ENABLED=false`                                                        |
| `VITE_EXECUTOR_URL`           | Override the network's Executor, which boards and renews offline    | `VITE_EXECUTOR_URL=http://localhost:7280`                                            |
| `VITE_EXECUTOR_RENEWAL_WINDOW`| Regtest only: the Executor's renewal window in seconds              | `VITE_EXECUTOR_RENEWAL_WINDOW=85800`                                                 |
| `VITE_MAX_PERCENTAGE`         | Override the max fee percentage (default 10)                        | `VITE_MAX_PERCENTAGE=5`                                                              |
| `VITE_NOSTR_RELAY_URL`        | Override the default Nostr relay URLs for backup                    | `VITE_NOSTR_RELAY_URL=wss://relay.example.com`                                       |
| `VITE_SENTRY_DSN`             | Enable Sentry error tracking (only in production, not on localhost) | `VITE_SENTRY_DSN=your-sentry-dsn`                                                    |
| `VITE_UTXO_MAX_AMOUNT`        | Override the server's utxoMaxAmount                                 | `VITE_UTXO_MAX_AMOUNT=-1`                                                            |
| `VITE_UTXO_MIN_AMOUNT`        | Override the server's utxoMinAmount                                 | `VITE_UTXO_MIN_AMOUNT=330`                                                           |
| `VITE_VERIFIED_ASSETS_URL`    | URL to fetch the verified assets list                               | `VITE_VERIFIED_ASSETS_URL=https://arklabshq.github.io/asset-registry/mutinynet.json` |
| `VITE_VTXO_MAX_AMOUNT`        | Override the server's vtxoMaxAmount                                 | `VITE_VTXO_MAX_AMOUNT=-1`                                                            |
| `VITE_VTXO_MIN_AMOUNT`        | Override the server's vtxoMinAmount                                 | `VITE_VTXO_MIN_AMOUNT=330`                                                           |
| `CI`                          | Set to `true` for Continuous Integration environments               | `CI=true`                                                                            |
| `GENERATE_SOURCEMAP`          | Disable source map generation during build                          | `GENERATE_SOURCEMAP=false`                                                           |

## Docker

The wallet is available as a Docker image on GitHub Container Registry.

### Pull and run

```bash
docker pull ghcr.io/arkade-os/wallet:latest
docker run -p 8080:80 ghcr.io/arkade-os/wallet:latest
```

Open [http://localhost:8080](http://localhost:8080) to view the wallet.

### Runtime configuration

Environment variables can be passed at runtime to configure the wallet without rebuilding the image:

```bash
docker run -p 8080:80 \
  -e VITE_OPERATOR_URL=https://arkade.computer \
  ghcr.io/arkade-os/wallet:latest
```

See the [Environment Variables](#environment-variables) table for all supported variables.

### Build locally

```bash
docker build -t arkade-wallet .

# With build-time configuration
docker build \
  --build-arg VITE_OPERATOR_URL=https://arkade.computer \
  -t arkade-wallet .
```

## Content Security Policy

The policy is served by nginx (`nginx-security-headers.conf`) for Docker and by `public/_headers` for Cloudflare
Pages. Both are static, so:

- Setting `VITE_CHATWOOT_BASE_URL` to a host other than `https://app.chatwoot.com` requires adding that origin to
  `script-src` in the file your deployment uses.
- The inline theme bootstrap in `index.html` is allowed by hash. `pnpm csp:check` (run on pre-commit and before
  `pnpm build`) verifies it; `pnpm csp:fix` updates it after editing that block.
- `public/_headers` allows `https://static.cloudflareinsights.com` because Cloudflare Web Analytics injects its
  beacon into HTML responses at the edge, so the script is not in the build. Beware of Cloudflare features that
  inject _inline_ script — Rocket Loader, Email Obfuscation — which the hash-only `script-src` blocks and
  `pnpm csp:check` cannot catch, since it only sees the built `index.html`.

## Getting Started

### Prerequisites

- Node.js v24.22.1 (see `.nvmrc`)
- PNPM >=8

### Installation

Install dependencies

```bash
pnpm install
```

## Development

### `pnpm run start`

Runs the app in the development mode.\
Open [http://localhost:3002](http://localhost:3002) to view it in the browser.

The page will reload if you make edits.\
You will also see any lint errors in the console.

### `pnpm run build`

Builds the app for production to the `dist` folder.\
It correctly bundles React in production mode and optimizes the build for the best performance.

The build is minified and the filenames include the hashes.\
Your app is ready to be deployed!

### `pnpm run regtest:start`

Starts the regtest environment and sets up the arkd instance.\
Requires Docker and Node.js v20.19+ or v22.12+. The stack is driven by the in-house
`arkade-regtest` Node CLI (`regtest/regtest.mjs`) — no Nigiri required.

Use `pnpm run regtest:stop` to stop it and `pnpm run regtest:clean` to tear it down.

### Funding your local wallet

To interact with Ark features, you need Regtest coins.

1. Copy your address from the wallet's **Receive** screen (ensure it starts with bcrt1 for Regtest).
2. Run the faucet command (the `--confirm` flag mines a block so the deposit confirms):

```bash
node regtest/regtest.mjs faucet <bcrt-address> <btc> --confirm
```

### e2e tests

> note: e2e tests require a regtest environment to be running.
> `pnpm run regtest:start` to start and setup the regtest environment.
> `pnpm run regtest:setup` verifies that arkd and the Nostr relay are reachable.

> note: e2e tests use playwright for ui testing, you may need to run
> `pnpm exec playwright install` once to download new browsers.

Run the tests with:

```bash
pnpm run test:e2e
```

Run the tests in interactive mode with:

```bash
pnpm run test:e2e --ui
```

Access the playwright code generator tool with:

```bash
pnpm run test:codegen
```

On CI the suite runs as four parallel jobs: two browser projects (`Mobile Chrome`,
`Google Chrome`) times two file groups defined in `.github/workflows/playwright.yml`:

- `assets-send`: `asset.test.ts`, `send.test.ts`
- `core`: every other file in `src/test/e2e/`

The groups list files explicitly, so **a new test file must be added to one of them**,
otherwise it will never run on CI.

## Payment requests in Contacts

1. In **Contacts**, select your Lightning address and choose **Enable requests**. This publishes a dedicated inbox public key, its network and relay list on your address. Anyone who knows your Lightning address can look these up. Both providers must support [inbox discovery](https://github.com/ArkLabsHQ/lnurl-server/pull/138).
2. Save their Lightning address, or a unified link containing one. Open the saved contact and choose **Allow requests**. The wallet verifies both listings and remembers the contact’s inbox key on this device. The saved destination stays intact for ordinary sends.
3. Choose **Request payment** and enter whole sats and an optional note. The request includes your Lightning address. A relay acknowledgement confirms publication only. The wallet waits 10 seconds between requests to the same contact in an unlocked session.
4. In **Contacts**, a new sender appears with an unverified address. **Verify and save contact** checks the sender’s provider and saves the address and key. You can also decline or block the sender without contacting their provider. A saved contact with requests turned off must be enabled from its details.
5. Review the saved contact, note, fixed amount and destination. The usual LNURL router prefers an available Arkade route and can quote Lightning. Where offered, you can share your return address via [LUD-18](https://github.com/lnurl/luds/blob/luds/18.md). This is off by default. If checked, Continue sends the address to the recipient’s provider at quote time even if you cancel. Each payment requires **Tap to Sign** after fee review.

For contacts without discovery, you can always send to their ordinary payment address. For direct Arkade requests on the same operator, open **My code**, exchange and verify the full codes, then paste each other’s code into the address field in **New contact**. Each code includes the network, Arkade receiving address and public inbox key. These requests still work with earlier wallets that supported codes.

To disconnect, edit a contact and turn off **Allow payment requests with this contact**. To stop listing your inbox, choose **Disable requests** on your own Lightning address. Removing the listing does not erase previously shared copies. A changed inbox key requires fresh approval.

The wallet reads requests while Contacts is open and the wallet is unlocked. It uses its configured Nostr relays and [NIP-59 gift wrapping](https://github.com/nostr-protocol/nips/blob/master/59.md). Relays see a recipient inbox key and connection metadata. Signed requests expire after seven days and delivery depends on relay availability. The wallet verifies the sender against the saved key and address, and checks its own receiving address again when signing.

The inbox reads up to five pages of 200 envelopes per relay and displays up to 200 recent requests. If history is incomplete, the inbox offers a retry. When older requests are hidden by the display limit, decline unwanted requests and tap **Retry** to load more. Live delivery continues on connected relays.

Request permissions stay on this device, separate from the address book. An inbox key can belong to only one saved address. Saving the same verified code again keeps its permission. Turning requests off in one tab updates the other tabs. Forgetting a contact revokes its permission even if a stale tab later restores the old contact row. Backups preserve the address book and omit permissions. Verify Lightning addresses or exchange codes again after a restore or when upgrading from a preview that tied permission only to the address.

If another tab changes a permission while you edit it, reopen the contact and review the current setting. Turning requests off stops a pending request from reaching any relay that has not yet been sent the message. It cannot recall a message already handed to a relay.

If saving a new contact fails after a payment, you can retry the save without sending money again. If the wallet cannot track the contact save, it asks you to add the contact manually. It still tries to save the destination and fee in Activity when the payment completes.

During restore you can retry just the address book or continue without it. A retry stops if another tab resets the wallet or changes the address book. Check the current contacts before starting another restore. If the wallet couldn't read the address book when setup began, choose **Restart wallet setup** after browser storage is available. You'll need to enter your recovery phrase or key again.

If reset fails, close other wallet tabs and try again. A contact database failure can stop reset before it clears any wallet data. If reset keeps failing and you need to erase this browser's wallet, verify your backup and recovery information first. Close every wallet tab and installed wallet window, then clear this site's data in your browser settings. This removes all local data for that site, including payment decisions that a backup cannot restore.

Signing or declining a request requires Web Locks and IndexedDB. Reload older wallet tabs so they all check for the latest contact and payment decisions before writing. Ordinary sends can still save a contact without Web Locks or IndexedDB. These browsers can track simultaneous first payments, but cannot coordinate concurrent edits to the address book.

If you reset the wallet in an older version and the first contact save fails after updating, reload the same tab and retry. This keeps addresses saved since the reset. You do not need to reset again.

While the wallet checks or submits a contact payment, another Send tab or manual settlement in the same browser must wait. If a send or settlement is already in progress, let it finish and tap to sign the request again. The wallet never queues the second payment. This coordination does not cover other devices or automatic operations in the background.

For direct Arkade requests, the operator's offchain minimum and maximum apply when requesting and signing. A Bitcoin payment can be below the dust threshold if the operator allows it. The SDK still needs spendable inputs totaling at least the dust threshold, even for a 1-sat payment.

When a contact payment uses Arkade, including through a Lightning address, the wallet checks spendable funds and whether it can return change, including any assets on the inputs. It refuses to spend extra sats as a change fee. If you need more funds to make change, you can top up and reopen the same request.

For Lightning addresses the wallet rechecks both inboxes and the quote before submitting. If the final review check fails before funding starts, you can reopen the request. Funding alone leaves a request unconfirmed. The inbox displays Paid when Activity confirms the matching payment. If the wallet cannot read the local request history, it blocks payment and shows a storage warning. If the wallet closes during signing, it may have recorded the attempt without receiving a result from the service worker. The request stays blocked as **Payment unconfirmed** to prevent a duplicate payment. Check Activity before paying again. A confirmed payment stays paid even if you disable requests during the send.

Reset removes local declines and payment status. After restoring or switching devices and reconnecting, even a paid request can reappear until it expires. The request review screen reminds you to check Activity before paying.

## App links

Another site can open the wallet with a query string. The wallet asks before it shares an address or sends funds, then returns to `callback` by navigating there. Build the link with `URLSearchParams` — a BIP21 and a callback are both URLs, and raw `&` / `?` will be parsed as the wallet's own query.

Connect (the address a user would copy from Receive, plus the x-only public key):

```
https://arkade.money/?action=connect&callback=https%3A%2F%2Farkade.trade%2Fconnect
```

Approval opens `callback?address=<ark address>&pubkey=<64 hex chars>`. Decline opens `callback?error=denied`.

Pay (the existing send screen, prefilled — nothing is broadcast until the user signs):

```
https://arkade.money/?action=send&request=<percent-encoded BIP21>&callback=https%3A%2F%2Farkade.trade%2Fvault
```

Success opens `callback?status=sent&txid=<txid>` when there is a txid. `sent` reports that the payment was committed; for swaps, `txid` is the funding transaction. An onchain swap keeps the wallet open and defers this callback until its payout claim is broadcast. Backing out opens `callback?error=denied`. `callback` is optional on send.

Error codes in `callback?error=<code>`: `denied` (the user declined or backed out) and `invalid` (the request was malformed, such as a bad action, address, or BIP21; sent only when the request still carried a valid `callback`).

`callback` must be `https`, or `http` on `localhost`, `127.0.0.1`, or `[::1]`. The whole query must stay under 6000 characters. The wallet appends its params; it does not fill a template, and it will not leave a pre-set `address` in place on decline.

An installed wallet on Chrome or Edge also handles the `web+arkade` protocol (`public/manifest.json` sends it to the hash). The actions are the same:

```
web+arkade://connect?callback=https%3A%2F%2Farkade.trade%2Fconnect
web+arkade://send?request=<percent-encoded BIP21>&callback=https%3A%2F%2Farkade.trade%2Fvault
```

The browser asks once before it lets the installed app own that protocol. Safari has no manifest protocol handler, so an iOS app uses the https link, which opens in the browser. That page shows **Open in App**: Chrome and Edge launch `web+arkade://` in the installed app, and Safari explains that it cannot switch there, so the request stays on this page. Ark notes keep using `web+arkade://` and are not treated as connect or send.

## Solver priority

Settings > Solvers has a compact Priority view with one row per give/receive direction. Open a direction to set its order in a sheet; the Cards view manages built-in and pasted cards, with add/edit forms in separate sheets. Manual priority is the default; move buttons adjust its saved order. Most used counts successful swaps from this wallet's persisted history and falls back to saved priority when that history cannot be read. Cost order estimates the requested trade amount from advertised fees and price feeds when quoting; Settings does not quote a reference amount.

Switch off a card to pause it across all directions, or switch off a solver in a direction sheet to pause only that route. Cards and saved priorities stay intact, and card-wide pauses preserve each direction's choices. A card's declared key also pauses its registry mirrors; cards without a key remain scoped to their local source. Pauses exclude new quote preparation, including cost-feed requests, while issued quotes and active swaps retain their selected solver.

Choose Prefer first in a direction sheet to try one enabled solver before the others. Sort the rest by Most used or Lowest estimated cost; a failed preferred solver still falls back to those candidates. No preference restores normal sorting. A missing or paused preferred solver is skipped while its saved choice remains available for later. Manual ordering also keeps the preferred solver first and lets you reorder the remainder.

Repeated quote failures temporarily move a solver behind healthy alternatives, including a saved preferred solver. Two consecutive failures start a one-minute cooldown; further failures double it up to fifteen minutes. A verified quote restores priority, and thirty quiet minutes forget the streak. Reliability is retained across reloads per network and direction. Cooling solvers remain enabled as last-resort fallbacks; the direction sheet explains their reduced priority without changing the saved preference. Cancellations and request limits do not count as solver faults.

Priorities are local to this wallet, scoped by network and ordered direction, and cleared on wallet reset. Solvers with different discovery public keys stay distinct even when names match. Quote preparation can try the next eligible solver; accepting a quote keeps that solver and the confirmed terms throughout funding and recovery.

## Open offers

Swap > View quotes uses saved solver routing when an enabled solver supports the requested swap.
After saved-solver discovery settles, it automatically searches open offers if no eligible solver
supports the pair/direction. It also falls back when every eligible solver uses fixed feed pricing
and their calculated quotes all exclude the amount. A negotiated solver's indicative feed price,
loading discovery and temporary quote/feed failures do not trigger a public search. The composer explains an automatic
search before View quotes; a supported route still offers a manual Find open offers action.
Public searches share the selected pair and amount on the configured Nostr relays; the recipient
address, invoice and wallet identity are not broadcast. Held Arkade assets remain selectable when
no known solver advertises their pair. Searches start only in the quote view, and failed searches
require a manual retry.

Open discovery uses the wallet's Nostr bootstrap relays (`VITE_NOSTR_RELAY_URL` overrides
them), together with known cards' relays. A solver must listen on a shared relay to reply;
an empty search does not prove that no solver exists.

Open responses carry signed solver cards, exact atomic price amounts and an expiry. The user
can choose any eligible offer. Selection requests a verified quote from that solver; worse
terms require a new choice. Confirmation accepts the retained quote, including when another
tab owns the swap driver. Settings pauses and trust restrictions continue to apply. Saving a
newly discovered solver is an optional action after a successful swap.

The composer supports swaps between Arkade assets. Bitcoin onchain payouts use native BTC
from Arkade. Onchain review
shows the prepared recipient and network; the receive amount is before the Bitcoin claim fee.
External EVM settlement and Lightning invoice targets are not exposed by this composer.
Existing Lightning send and receive flows continue to use their existing screens.

## Troubleshooting

### `address already in use` (Port 5000) on macOS

macOS AirPlay Receiver uses port 5000 by default, which conflicts with the regtest stack.

- **Fix:** Go to `System Settings > General > AirDrop & Handoff` and disable **AirPlay Receiver**.
