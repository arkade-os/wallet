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

## Chained swap routes

In **Swap**, pick a source and destination and enter the source amount. When a direct quote is unavailable, choose
**Find a route**. The wallet can combine directed quotes from enabled providers and shows each leg, the intermediate
amounts, the carriers, and the exact final payout before confirmation. A route can start with a held asset or with
an externally paid Lightning invoice. The Lightning invoice is available after the first leg is saved for recovery.

The wallet funds each next leg from the previous swap's verified wallet output. A composed swap can settle one leg
and then stop if a later quote expires. The intermediate proceeds remain spendable in the wallet. If you leave and
return to the route, continuing requires a new action. Wallet activity shows the progress of each individual swap.

### Paying a Lightning invoice with an Arkade asset

Open **Send**, enter an amount-bearing Lightning invoice, and continue to review. Choose **Pay with an asset**
to check whether a held asset can cover the payment. Review the asset amount, BTC deposit carrier, intermediate
BTC payout, and exact invoice amount before confirming.

The asset swap credits your wallet with the exact BTC needed for the reviewed Lightning swap. Keep the review
open while it converts so the wallet can fund the invoice from that payout while the reviewed quote is live.
If you close the review or the quote expires before Lightning funding starts, any converted BTC stays in your
wallet. Review the invoice again to pay from BTC if it is still valid. Wallet activity shows the asset swap and
the Lightning payment as they settle. Asset-funded payments use a secure browser context with Web Locks support.

## Operator outages

A wallet that has previously loaded on this browser can unlock and show its last synced balance and activity during a temporary Arkade operator outage. Settings and local backup controls remain accessible. The wallet checks for reconnection and resumes operator-dependent actions when the service returns. First-time setup requires a reachable operator.

## Recovering an asset mint

Open **Settings → Advanced → Arkade Mint** to enable minting or resume a previous mint.
Open **Home → Accounts → Manage** to find your existing assets or track new ones. Use **Show on Home** to set whether
an asset appears under Accounts, including tracked assets with a zero balance. Unverified assets are hidden by default.

Minting with a new control asset requires two separate issuances. The wallet saves a local recovery record before
submitting each one and imports the control asset as soon as its issuance is known. If the control asset is not yet
spendable, the wait ends after 60 seconds; return to the mint screen and resume the original mint without issuing
another control asset. This flow requires Web Locks support and a secure browser context.

If an issuance's outcome is unknown (for example, the browser closed while submitting it), the wallet cannot
determine safely whether retrying would create a duplicate. Check wallet activity and contact support before
discarding the recovery record. Discarding it or clearing browser storage can make a later mint incur another fee.
Recovery records are stored in this browser, not in the Nostr backup; use the same wallet and operator to resume.

## Environment Variables

| Variable                       | Description                                                         | Example Value                                                                        |
| ------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `VITE_OPERATOR_URL`            | Override the default operator URL (`VITE_ARK_SERVER` still works)   | `VITE_OPERATOR_URL=http://localhost:7070`                                            |
| `VITE_APP_VERSION`             | App version string shown in support diagnostics                     | `VITE_APP_VERSION=1.2.3`                                                             |
| `VITE_CHATWOOT_WEBSITE_TOKEN`  | ChatWoot website token for customer support integration             | `VITE_CHATWOOT_WEBSITE_TOKEN=your-token`                                             |
| `VITE_CHATWOOT_BASE_URL`       | ChatWoot server base URL for customer support integration           | `VITE_CHATWOOT_BASE_URL=https://app.chatwoot.com`                                    |
| `VITE_EXECUTOR_ENABLED`        | Set to `false` to turn the Executor off (no in-app setting)         | `VITE_EXECUTOR_ENABLED=false`                                                        |
| `VITE_EXECUTOR_URL`            | Override the network's Executor, which boards and renews offline    | `VITE_EXECUTOR_URL=http://localhost:7280`                                            |
| `VITE_EXECUTOR_RENEWAL_WINDOW` | Regtest only: the Executor's renewal window in seconds              | `VITE_EXECUTOR_RENEWAL_WINDOW=85800`                                                 |
| `VITE_MAX_PERCENTAGE`          | Override the max fee percentage (default 10)                        | `VITE_MAX_PERCENTAGE=5`                                                              |
| `VITE_NOSTR_RELAY_URL`         | Override the default Nostr relay URLs for backup                    | `VITE_NOSTR_RELAY_URL=wss://relay.example.com`                                       |
| `VITE_SENTRY_DSN`              | Enable Sentry error tracking (only in production, not on localhost) | `VITE_SENTRY_DSN=your-sentry-dsn`                                                    |
| `VITE_UTXO_MAX_AMOUNT`         | Override the server's utxoMaxAmount                                 | `VITE_UTXO_MAX_AMOUNT=-1`                                                            |
| `VITE_UTXO_MIN_AMOUNT`         | Override the server's utxoMinAmount                                 | `VITE_UTXO_MIN_AMOUNT=330`                                                           |
| `VITE_VERIFIED_ASSETS_URL`     | URL to fetch the verified assets list                               | `VITE_VERIFIED_ASSETS_URL=https://arklabshq.github.io/asset-registry/mutinynet.json` |
| `VITE_VTXO_MAX_AMOUNT`         | Override the server's vtxoMaxAmount                                 | `VITE_VTXO_MAX_AMOUNT=-1`                                                            |
| `VITE_VTXO_MIN_AMOUNT`         | Override the server's vtxoMinAmount                                 | `VITE_VTXO_MIN_AMOUNT=330`                                                           |
| `CI`                           | Set to `true` for Continuous Integration environments               | `CI=true`                                                                            |
| `GENERATE_SOURCEMAP`           | Disable source map generation during build                          | `GENERATE_SOURCEMAP=false`                                                           |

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

## Payment routes

**Settings → Advanced → Payment routes** has two views. **Routes** shows the asset and rail on each side of a payment pair. Open a pair to set its provider order. **Providers** manages built-in, registry, and pasted cards.

**Manual order** is the default. Use the move buttons to arrange providers. **Most used** counts completed swaps from wallet history and falls back to manual order when history is unavailable. **Lowest estimated fee** ranks providers when quoting the requested amount, using advertised fees and price feeds.

Switch off a card to pause it across all directions, or switch off a solver in a direction sheet to pause only that route. Cards and saved priorities stay intact, and card-wide pauses preserve each direction's choices. A card's declared key also pauses its registry mirrors; cards without a key remain scoped to their local source. Pauses exclude new quote preparation, including cost-feed requests, while issued quotes and active swaps retain their selected solver.

Choose **Try first** on a provider row to prioritize it when it can quote. Other providers follow the pair's selected order. **Clear** returns the preferred provider to the regular order. A missing or paused first choice stays saved and eligible fallbacks can still quote.

For BTC from Arkade to Bitcoin, **Collaborative exit** is a row after the providers. Choose **Try first** on it to try the collaborative exit before any solver, or on a provider to put the solver route first again. Provider ordering applies within the solver route. The solver's recipient amount is an estimate because the claim fee can change. A Bitcoin URI with a fixed amount uses the collaborative exit to pay that exact amount. Lightning receive uses the wallet's LNURL server.

On the send review, **Change route** shows the current provider and other eligible saved providers. For an address-only Bitcoin send it also offers collaborative exit. Tick **Remember this next time** in the picker before choosing a route to save that choice after funding.

**Open offers** starts at **When needed**. If saved providers cannot quote a payment, review opens a public search for the pair and amount. Choose **Ask first** to approve searches as they come up or **Off** to disable them.

On supported routes, **Open offers** is an entry in the solver list. Choose **Try first** on that entry to open the public offer picker before requesting a saved quote for that direction. Enabled providers can still bid. The wallet-wide **Open offers** setting controls when the search starts.

An asset payment link names the recipient and asset, and may also fix the amount. **Pay with** offers direct payment when the wallet holds enough of the requested asset, or a Bitcoin-funded swap. You choose an open offer before reviewing its firm quote. Only the selected provider gets the recipient address.

Payment swap receipts and Activity details show the recorded payee. Use **Save as contact** for a reusable address. One-time Lightning invoices appear in the receipt for reference.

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
