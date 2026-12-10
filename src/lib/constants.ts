import { hex } from '@scure/base'
import { NetworkName, type DelegationOptions } from '@arkade-os/sdk'
import { registryIndexUrl, type Network } from '@arkade-os/solver-discovery'

export const arknoteHRP = 'arknote'
export const defaultFee = 0
export const testDomains = ['dev.arkade.money', 'next.arkade.money', 'pages.dev', 'localhost']
export const devOperatorUrl = 'http://localhost:7070'
export const testOperatorUrl = 'https://mutinynet.arkade.sh'
export const mainOperatorUrl = 'https://arkade.computer'
export const defaultPassword = 'noah'
export const minSatsToNudge = 100_000
export const maxPercentage = import.meta.env.VITE_MAX_PERCENTAGE ?? 10
export const enableChainSwapsReceive = import.meta.env.VITE_CHAIN_SWAPS_RECEIVE_ENABLED === 'true'

export const fromRuntimeEnv = (value: string | undefined): string | undefined =>
  value && !value.startsWith('__VITE_') ? value : undefined

// VITE_ARK_SERVER is the deprecated name, still read so existing deployments keep working
export const envOperatorUrl = (): string | undefined =>
  fromRuntimeEnv(import.meta.env.VITE_OPERATOR_URL) ?? fromRuntimeEnv(import.meta.env.VITE_ARK_SERVER)

export const defaultOperatorUrl = () => {
  const operatorUrl = envOperatorUrl()
  if (operatorUrl) return operatorUrl
  for (const domain of testDomains) {
    if (window.location.hostname.includes(domain)) {
      return window.location.hostname.includes('localhost') ? devOperatorUrl : testOperatorUrl
    }
  }
  return mainOperatorUrl
}

export const isMainnet = (network: NetworkName | string): boolean =>
  !!network && network !== 'testnet' && network !== 'mutinynet' && network !== 'signet' && network !== 'regtest'

// regtest: arkade-regtest's `executor` profile
const EXECUTOR_URL: Record<NetworkName, string | null> = {
  bitcoin: 'https://executor.arkade.sh',
  mutinynet: 'https://executor.mutinynet.arkade.sh',
  signet: null,
  regtest: 'http://localhost:7280',
  testnet: null,
}

// env override first (any network), then the per-network table
const serviceUrlForNetwork = (
  envValue: string | undefined,
  table: Record<NetworkName, string | null>,
  network: NetworkName,
) => fromRuntimeEnv(envValue) ?? table[network] ?? undefined

// An explicit VITE_SOLVER_REGISTRY_URL still names a URL for any network;
// otherwise the index comes from the library. Regtest is the exception: the dev
// harness (`pnpm regtest:start` runs `build:markets`) writes its solver card to
// public/solver-registry/regtest.json, which this app serves at :3002. The
// library's published regtest.json is a different, hosted stack, so dropping
// this override leaves local swaps with no solver.
const REGTEST_REGISTRY_URL = 'http://localhost:3002/solver-registry/regtest.json'

export const getSolverRegistryUrl = (network: Network): string =>
  fromRuntimeEnv(import.meta.env.VITE_SOLVER_REGISTRY_URL) ??
  (network === 'regtest' ? REGTEST_REGISTRY_URL : registryIndexUrl(network))

// The x-only key of the arkade signer co-signing swap covenants (a separate
// service from arkd). This is a fact about the SOLVER's deployment, not a
// value the client may look up: clients have no network path to the emulator,
// only the solver and covclaimd do, so `@arkade-os/swap` deliberately neither
// fetches nor verifies it (arkade-os/ts-sdk#691) and takes it from the caller.
//
// This table is now the FALLBACK, not the only source. A corridor market whose
// card carries `emulator_pubkey` (arkade-os/solver-registry#18) is authoritative
// and the client derives against it; the pins below keep a network working until
// its solver publishes one, and are what a wallet compares the card against.
const EMULATOR_PUBKEY: Record<NetworkName, string | null> = {
  // Matches the SDK's own per-network pin (BITCOIN_EMULATOR_PUBKEY, ts-sdk
  // networks.ts), re-checked against the deployment's own signer key; a
  // mainnet Lightning send against this key settled end to end on
  // 2026-08-12.
  bitcoin: '0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e',
  // read from the mutinynet deployment's own signer key on 2026-08-07 — the
  // same value the client used to fetch live at swap time, stored in its
  // compressed form. Pinning does not make it more trusted; it makes it
  // reviewable, and stops the host swapping it under a running client.
  mutinynet: '03f823b9b2febc81f4af967e77aed2f541cbd3397c6d8f5a72e32eb7b471af889a',
  signet: null,
  // per-deployment: a local stack generates its own co-signer key, so there is
  // no constant to pin. Set VITE_EMULATOR_PUBKEY to your emulator's signer
  // key.
  regtest: '02999413c46fa10ada5cbc4bcc79a1d09160c2ba3cfc812705d7a13e5e545fb2a9',
  testnet: null,
}

/** Networks whose Executor registers the operator-only templates (arkd ≥ 0.9.27, executor ≥ 0.0.7),
 * so it gets no emulator override there unless VITE_EMULATOR_PUBKEY names one. Mutinynet rotated
 * its signer off the pin above, which `/v1/info` now lists among `deprecatedSigners`.
 *
 * Executor only: swaps keep the pin, since the mutinynet solver refuses any other co-signer
 * (`unsupported_emulator_pubkey`). Needs an SDK that does not refuse an operator whose
 * `/v1/info` leaves `version` empty, as mutinynet's does. */
const EXECUTOR_OPERATOR_COSIGNED: ReadonlySet<NetworkName> = new Set<NetworkName>(['mutinynet'])

/** The configured co-signer key as configured — compressed hex for every pin
 * above, which is the shape `@arkade-os/swap` and the Executor take as their
 * override. Without one, swap derives covenants under the operator's signer
 * key and the Executor registers the contract the operator's key alone signs,
 * so passing it keeps both on the standalone emulator this table names. */
export const getEmulatorPubkeyHexForNetwork = (network: NetworkName): string | undefined =>
  serviceUrlForNetwork(import.meta.env.VITE_EMULATOR_PUBKEY, EMULATOR_PUBKEY, network)

/** The covenant co-signer's x-only key (32 bytes), or undefined when this
 * network has none configured. Compressed (33-byte) values are accepted and
 * narrowed, matching the SDK's own normalization. A malformed value reads as
 * absent: failing closed disables swaps, where passing garbage through would
 * derive a covenant the solver cannot fill. */
export const getEmulatorPubkeyForNetwork = (network: NetworkName): Uint8Array | undefined => {
  const configured = getEmulatorPubkeyHexForNetwork(network)
  if (!configured) return undefined
  try {
    const key = hex.decode(configured)
    if (key.length === 33) return key.slice(1)
    return key.length === 32 ? key : undefined
  } catch {
    return undefined
  }
}

/** 66 lowercase hex chars with an 02/03 prefix — a compressed secp256k1 point,
 * the only shape `@arkade-os/swap`'s `resolveEmulatorPubkey` accepts. */
const COMPRESSED_PUBKEY_HEX = /^0[23][0-9a-f]{64}$/

/**
 * The compressed (33-byte) hex `@arkade-os/swap` takes as its `emulatorPubkey`
 * override, or undefined when the configured key is absent, x-only, or
 * malformed — in which case the package falls back to the operator's signer key.
 *
 * Same env/table source as {@link getEmulatorPubkeyForNetwork}, different shape
 * gate: that one feeds the covenant derivation, which wants the x-only form and
 * narrows a compressed value to reach it. This one cannot narrow in the other
 * direction — re-adding the 02/03 prefix to an x-only key is a coin flip between
 * two distinct points — so an x-only value reads as NO override rather than as a
 * guess.
 *
 * The trap that leaves: a deployment whose `VITE_EMULATOR_PUBKEY` is x-only
 * keeps the QR corridor's rendezvous working (it compares against the card's own
 * x-only key) while the RFQ override goes absent, so RFQ requests name the
 * operator's signer key instead of the configured emulator, and a solver that
 * cannot co-sign under it refuses the quote. A deployment that wants regtest RFQ
 * on its own emulator must configure the compressed form.
 */
export const getEmulatorPubkeyOverrideForNetwork = (network: NetworkName): string | undefined => {
  const configured = getEmulatorPubkeyHexForNetwork(network)
  return configured && COMPRESSED_PUBKEY_HEX.test(configured) ? configured : undefined
}

/** {@link getEmulatorPubkeyOverrideForNetwork} for the Executor: none on a network in
 * {@link EXECUTOR_OPERATOR_COSIGNED} unless VITE_EMULATOR_PUBKEY sets one, so the Executor registers
 * the templates the operator's signer co-signs alone there. */
export const getExecutorEmulatorPubkeyOverrideForNetwork = (network: NetworkName): string | undefined =>
  EXECUTOR_OPERATOR_COSIGNED.has(network) && !fromRuntimeEnv(import.meta.env.VITE_EMULATOR_PUBKEY)
    ? undefined
    : getEmulatorPubkeyOverrideForNetwork(network)

// The Executor is always on unless the build switches it off (VITE_EXECUTOR_ENABLED=false, e.g. Playwright).
// fromRuntimeEnv keeps Docker's __VITE_EXECUTOR_ENABLED__ placeholder from being constant-folded away by the minifier.
export const isExecutorEnabled = (): boolean => fromRuntimeEnv(import.meta.env.VITE_EXECUTOR_ENABLED) !== 'false'

// With an Executor, deposits to the boarding address are boarded, and the coins renewed, while the wallet is offline.
export const getExecutorUrlForNetwork = (network: NetworkName): string | undefined =>
  serviceUrlForNetwork(import.meta.env.VITE_EXECUTOR_URL, EXECUTOR_URL, network)

const EXECUTOR_RENEWAL_WINDOW: Partial<Record<NetworkName, number>> = { regtest: 43_200 }

// Regtest only, to watch a renewal: the Executor renews a coin once its remaining life is within the window,
// so one just short of the expiry (85800 = 1 day - 10 min) renews each coin minutes after it is created.
const regtestRenewalWindowOverride = (): number | undefined => {
  const value = Number(fromRuntimeEnv(import.meta.env.VITE_EXECUTOR_RENEWAL_WINDOW))
  return Number.isInteger(value) && value > 0 ? value : undefined
}

export const getExecutorParams = (network: NetworkName): DelegationOptions => ({
  renewalWindow:
    (network === 'regtest' ? regtestRenewalWindowOverride() : undefined) ?? EXECUTOR_RENEWAL_WINDOW[network] ?? 30 * 60,
  maxFee: 1_000,
})

// The Taxi a receiver may name in his own asset requests. Its operator key is read from its
// /v1/info, never pinned; a network with no entry hides the option.
const RECEIVER_TAXI_URL: Record<NetworkName, string | null> = {
  bitcoin: null,
  mutinynet: 'https://taxi.mutinynet.arkade.sh',
  signet: null,
  regtest: null,
  testnet: null,
}

export const getReceiverTaxiUrlForNetwork = (network: NetworkName): string | undefined =>
  serviceUrlForNetwork(import.meta.env.VITE_TAXI_URL, RECEIVER_TAXI_URL, network)
