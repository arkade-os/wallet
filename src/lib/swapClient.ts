/**
 * The wallet's one `@arkade-os/swap` client.
 *
 * The v2 client IS the package root as of ts-sdk M8: `createSwapClient` is this
 * one and no longer #793's v1 facade, the `/client` subpath that disambiguated
 * them on the release branch is gone, and everything below the client — requests,
 * covenants, records, the RFQ transports — answers to `@arkade-os/swap/protocol`
 * (see `meta/tracks/swap-sdk-v2/08-deprecations.md`).
 *
 * What the client now owns that this wallet used to: market discovery and
 * selection, which corridor a destination implies, decoding the invoice, the
 * transport to the solver's rendezvous, funding, persistence, the drive, the
 * claim (Lightning and L1) and the refund. What is left here is configuration the client cannot
 * infer:
 *
 * - **discovery.** Which registry to ask and which cards ship with the build.
 * - **the BOLT11 decoder.** A corridor override, so the wallet's own gates
 *   (`InvoiceRejected`) run on the payer's invoice on a send and on the SOLVER's
 *   hold invoice on a receive — one set of rules for both directions.
 * - **the co-signer key.** A fact about the solver's deployment that no client
 *   can look up; the operator's signer key is the fallback.
 *
 * No server URL and no providers built from one: `ServiceWorkerWallet` answers
 * `getOperatorInfo`, `getOutputIndexer` and `getSubmitProvider`, so chain reads
 * and broadcast go through the worker's own connection rather than a second one
 * opened beside it. No transport either — the client opens the card's own Nostr
 * rendezvous, which is the only shipped transport that can attest who answered.
 */
import { RestExecutorProvider, type Identity, type NetworkName, type Wallet } from '@arkade-os/sdk'
import { createSwapClient, type SwapClient, type SwapClientConfig } from '@arkade-os/swap'
import { getEmulatorPubkeyOverrideForNetwork } from './constants'
import { electrumProvider } from './electrum'
import { toInvoiceFacts } from './lnSwap'
import { discoveryOptions } from './swapMarkets'
import { candidateUsage } from './swapRecords'
import { assetSwapRepository } from './swapRepository'
import { effectiveSolverRouting } from './solverRouting'
import { solverHealth } from './solverHealth'
import { getActiveLanguage } from './language'
import { translations } from './i18n'
import { guardSwapAccept, guardSwapOperator, InterruptedSendError, swapWallet } from './signers/swaps'

export class SwapsHeldElsewhere extends Error {
  constructor() {
    const lang = getActiveLanguage()
    super(translations[lang].swap.heldElsewhere)
    this.name = 'SwapsHeldElsewhere'
  }
}

export const makeSwapClient = (
  wallet: SwapClientConfig['wallet'],
  network: NetworkName,
  executorUrl?: string,
  /** Signs what the client does on its own, for a signer that can refuse. Only a wallet in this page has one. */
  signer?: Identity,
): SwapClient => {
  // createSwapClient is inert; preference callbacks run lazily after this assignment.
  const client: SwapClient = createSwapClient({
    wallet: signer ? swapWallet(wallet as Wallet, signer) : wallet,
    ...(signer ? { operator: guardSwapOperator(wallet) } : {}),
    repository: assetSwapRepository,
    discovery: discoveryOptions(network),
    policy: {
      solverRouting: {
        health: solverHealth,
        failover: true,
        preferences: async ({ network, direction, candidates }) => {
          const preferences = effectiveSolverRouting(network, direction, candidates)
          if (preferences.mode !== 'usage') return preferences
          try {
            const cards = candidates.map(({ card }) => card)
            return { ...preferences, usage: candidateUsage(await client.swaps(), cards, network, direction) }
          } catch {
            // Usage stays advisory even if an eager callback reads client before assignment.
            return preferences
          }
        },
      },
    },
    corridors: {
      onchain: {
        // No `claim`: the client's built-in one claims both the legacy two-leaf
        // HTLC and the unified covenant HTLC (operator co-signed, fee fixed at
        // quote time), bumps a stuck claim, and records the claim before it can
        // leave. Its fee rate is the relay floor raised by this provider's live
        // estimate.
        chain: { provider: electrumProvider(network) },
        ...(executorUrl ? { executor: { provider: new RestExecutorProvider(executorUrl) } } : {}),
      },
      lightning: {
        // The wallet's own decoder, applied by the corridor to the SOLVER's hold
        // invoice before it is shown: it throws `InvoiceRejected` on a wrong
        // network or an already-expired invoice, and skipping that is what loses
        // the payment.
        decode: (bolt11) => toInvoiceFacts(bolt11, network),
      },
    },
    // Compressed hex only: the package cannot re-add an 02/03 prefix to an
    // x-only value, so a configured key in that shape reads as NO override and
    // the package falls back to the operator's signer key (`signerPubkey`).
    emulatorPubkey: getEmulatorPubkeyOverrideForNetwork(network),
    // `drive: "auto"` is the default: construction restores, and arms only when
    // live swaps exist or on the first accept. The Web Lock in `providers/swaps`
    // is what keeps a second tab from arming a second drive over one repository.
  })

  if (signer)
    guardSwapAccept(client, assetSwapRepository, () => {
      if ((wallet as Wallet).hasDeferredPendingTxRecovery) throw new InterruptedSendError()
    })
  return client
}
