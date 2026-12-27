# Connected apps

Arkade Connect lets a separate app ask this wallet for an address, a balance, a payment or a message signature. The wallet keeps the keys. This experimental feature is off by default. Try it on regtest with a test wallet.

## Pair an app

1. Enable developer mode or set `VITE_CONNECT_ENABLED=true` when building the wallet. The Docker image also accepts this setting at startup.
2. Open the link from the app, scan its QR code or paste the link in **Settings → Connected apps**. Unlock the wallet and keep it open. A browser without Web Locks or BroadcastChannel cannot serve requests. Only one tab handles requests at a time.
3. Check the network, operator, requested permissions, relay addresses and expiry. The app supplies its name and website. A familiar name alone cannot identify it. Decline an unexpected request.
4. Compare the full payout address shown by the app with your wallet. Connected apps see the same public key and payout address, so they can link your activity across apps. Your private key stays in the wallet.

Relays carry encrypted messages. They can still observe connection keys and timing. Keep the pairing link private. Locking stops requests until you unlock again. **Disconnect** in **Settings → Connected apps** ends access and removes the connection key. It cannot recall an issued signature or a payment already sent.

## What the permissions allow

| Method | What the app can do |
| --- | --- |
| `get_info` | Read the agreed wallet information and payout address. |
| `get_balance` | Read the wallet balance, including asset holdings, while connected. |
| `ark_pay` | Ask you to pay one Arkade address in sats. Review the full destination, amount and network fee for each new payment. |
| `ark_sign_message` | Ask you to sign a message with the agreed prefix. Review the fields, exact bytes and digest. Only software identities that support this signing operation can grant it. |

Granting read access lets the app read that information again without a new prompt. Every new payment and signature needs approval. The wallet can check bytes and amounts. The app supplies labels and descriptions, which can misrepresent their meaning. Decline if you cannot verify what you would sign.

This version supports relay pairing. It refuses transaction signing, separate app keys and standing spending permissions. Embedded apps and background notifications are outside this version. The one-time callback links in the [wallet README](../README.md) remain separate.

## Interrupted payments

If a reply is lost, the app should ask again on the same connection with the **same payment ID and details**. The wallet remembers refusals as well as sends. It rejects changed details under an existing ID. An unknown outcome stays pending while the wallet checks the original coins. Check activity before starting another payment. A fresh ID or a new connection can cause a second payment.

The wallet saves encrypted connection state and a payment journal in this browser profile. Clearing site data or resetting the wallet removes that local history. Resolve outstanding payments first.

## Develop and test

Use the [SDK pairing API and examples](https://github.com/arkade-os/ts-sdk/tree/f535121d99be83afee662d7ee3bbaffd7eceea20/packages/connect) with the same network and operator public key as the wallet. Request only the supported methods above. For a web wallet, use `walletLink(link, 'https://wallet.example/#%s')` with the actual wallet origin. The fragment keeps the link out of the web server's request URL.

With the [regtest stack](../regtest) running, including its relay on port 7777, run the focused checks from the wallet root.

```sh
pnpm exec vitest run src/test/lib/connect src/test/providers/connect.test.tsx
pnpm run test:e2e src/test/e2e/connect.test.ts
```

The browser suite pairs a separate SDK client and checks the balance. It compares a named message field, exact bytes and SHA-256 digest on the approval screen with the SDK's review, then verifies the returned signature. It also sends a regtest payment, reloads, reproduces a lost reply, declines another payment, disconnects and checks a link opened in a newly created wallet with Connect disabled.

### Package provenance

The SDK package is private during review. The dependency in `vendor/arkade-os-connect-0.0.0.tgz` comes from [ts-sdk #1420](https://github.com/arkade-os/ts-sdk/pull/1420), commit `f535121d99be83afee662d7ee3bbaffd7eceea20`. Its SHA-256 is `4880d15ba6a68359ac8f2270814ae8916fa8d4e4d82c6539097d33203c4fa65a`.

To reproduce the package, use that checkout of ts-sdk with its pinned pnpm version and a POSIX-compatible script shell.

```sh
pnpm install --frozen-lockfile
pnpm -C packages/sdk build
pnpm -C packages/connect pack
sha256sum packages/connect/arkade-os-connect-0.0.0.tgz
```

When updating the package, replace the tarball and refresh its lockfile integrity together. Rerun the frozen install and both checks before updating the recorded revision and hash.
