import {
  ArkAddress,
  type IssuanceParams,
  type IssuanceResult,
  type KnownMetadata,
  type ServiceWorkerWallet,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { translations } from './i18n'
import { getActiveLanguage } from './language'
import { signerErrorOf } from './signers/types'

const KEY = 'pendingAssetMint'
const WAIT_MS = 60_000
const POLL_MS = 2_000

export class ControlAssetTimeoutError extends Error {
  constructor() {
    const lang = getActiveLanguage()
    super(translations[lang].mint.errorMintingControlAsset)
  }
}

type Wallet = Pick<ServiceWorkerWallet, 'assetManager' | 'getAddress' | 'getContractManager' | 'getSpendableVtxos'>

export type PendingAssetMint = {
  walletAddress: string
  server: string
  amount: string
  metadata: KnownMetadata
  controlAmount: string
  controlMetadata: KnownMetadata
  stage: 'issuing-control' | 'control-ready' | 'issuing-asset' | 'asset-ready'
  control?: IssuanceResult
  asset?: IssuanceResult
}

/** Whether `address` pays to one of this wallet's contracts. `getAddress()` has answered the own receive key, an
 * Executor twin and a rotated HD key over time, so a record's address is matched by contract, not by string. */
async function ownsAddress(wallet: Wallet, address: string): Promise<boolean> {
  let script: string
  try {
    script = hex.encode(ArkAddress.decode(address).pkScript)
  } catch {
    return false
  }
  const manager = await wallet.getContractManager()
  return (await manager.getContracts({ script })).length > 0
}

export function readPendingAssetMint(): PendingAssetMint | null {
  const raw = localStorage.getItem(KEY)
  if (!raw) return null
  const pending: PendingAssetMint = JSON.parse(raw)
  if (
    !pending ||
    typeof pending.walletAddress !== 'string' ||
    typeof pending.server !== 'string' ||
    typeof pending.amount !== 'string' ||
    !/^\d+$/.test(pending.amount) ||
    typeof pending.controlAmount !== 'string' ||
    !/^\d+$/.test(pending.controlAmount) ||
    !pending.metadata ||
    !pending.controlMetadata ||
    !['issuing-control', 'control-ready', 'issuing-asset', 'asset-ready'].includes(pending.stage) ||
    (pending.stage !== 'issuing-control' && (!pending.control?.assetId || !pending.control.arkTxId)) ||
    (pending.stage === 'asset-ready' && (!pending.asset?.assetId || !pending.asset.arkTxId))
  ) {
    const lang = getActiveLanguage()
    throw new Error(translations[lang].errors.invalidPendingAssetMintRecord)
  }
  return pending
}

export function savePendingAssetMint(pending: PendingAssetMint): void {
  localStorage.setItem(KEY, JSON.stringify(pending))
}

export function clearPendingAssetMint(): void {
  localStorage.removeItem(KEY)
}

export async function withAssetMintLock<T>(run: () => Promise<T>): Promise<T> {
  if (!navigator.locks) {
    const lang = getActiveLanguage()
    throw new Error(translations[lang].errors.assetMintRecoveryRequiresWebLocks)
  }
  return navigator.locks.request('asset-mint', { ifAvailable: true }, async (lock) => {
    if (!lock) {
      const lang = getActiveLanguage()
      throw new Error(translations[lang].errors.assetMintInProgress)
    }
    return run()
  })
}

export async function waitForControlAsset(wallet: Wallet, assetId: string, timeoutMs = WAIT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let releasePoll: (() => void) | undefined
  let cancelled = false
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      cancelled = true
      reject(new ControlAssetTimeoutError())
    }, timeoutMs)
  })
  const poll = async () => {
    while (!cancelled) {
      const coins = await wallet.getSpendableVtxos({
        withRecoverable: false,
        genericallySpendableOnly: true,
        requireSynced: true,
      })
      if (cancelled) return
      if (coins.some((coin) => coin.assets?.some((asset) => asset.assetId === assetId && asset.amount > 0n))) return
      await new Promise<void>((resolve) => {
        releasePoll = resolve
        pollTimer = setTimeout(resolve, POLL_MS)
      })
      releasePoll = undefined
    }
  }
  try {
    await Promise.race([poll(), timeout])
  } finally {
    cancelled = true
    clearTimeout(timer)
    clearTimeout(pollTimer)
    releasePoll?.()
  }
}

export async function runNewAssetMint(
  wallet: Wallet,
  server: string,
  create: { amount: bigint; metadata: KnownMetadata; controlAmount: bigint; controlMetadata: KnownMetadata } | null,
  onChange: (pending: PendingAssetMint | null) => void,
  onControl: (pending: PendingAssetMint) => void,
  onComplete: (pending: PendingAssetMint) => void,
): Promise<PendingAssetMint> {
  return withAssetMintLock(async () => {
    const walletAddress = await wallet.getAddress()
    let pending = readPendingAssetMint()
    if (pending && (!(await ownsAddress(wallet, pending.walletAddress)) || pending.server !== server)) {
      throw new Error('A pending asset mint belongs to another wallet or operator. Restore it before minting.')
    }
    if (pending && create) {
      onChange(pending)
      throw new Error('A previous asset mint needs recovery before starting a new mint.')
    }
    const save = (next: PendingAssetMint) => {
      savePendingAssetMint(next)
      pending = next
      onChange(next)
    }
    if (!pending) {
      if (!create) throw new Error('No pending asset mint was found.')
      pending = {
        walletAddress,
        server,
        amount: create.amount.toString(),
        metadata: create.metadata,
        controlAmount: create.controlAmount.toString(),
        controlMetadata: create.controlMetadata,
        stage: 'issuing-control',
      }
      save(pending)
      let control: IssuanceResult
      try {
        control = await wallet.assetManager.issue({ amount: create.controlAmount, metadata: create.controlMetadata })
      } catch (error) {
        if (signerErrorOf(error)) {
          clearPendingAssetMint()
          onChange(null)
        }
        throw error
      }
      if (!control.arkTxId || !control.assetId)
        throw new Error(translations[getActiveLanguage()].send.errorSendingTransaction)
      save({ ...pending, stage: 'control-ready', control })
    }
    if (pending.stage === 'issuing-control' || pending.stage === 'issuing-asset') {
      throw new Error(
        'The issuance outcome is unknown. Check wallet activity and contact support before starting again.',
      )
    }
    if (!pending.control) throw new Error('Missing control asset in pending mint.')
    onControl(pending)
    if (pending.stage === 'control-ready') {
      await waitForControlAsset(wallet, pending.control.assetId)
      const params: IssuanceParams = {
        amount: BigInt(pending.amount),
        metadata: pending.metadata,
        controlAssetId: pending.control.assetId,
      }
      save({ ...pending, stage: 'issuing-asset' })
      let asset: IssuanceResult
      try {
        asset = await wallet.assetManager.issue(params)
      } catch (error) {
        if (signerErrorOf(error)) save({ ...pending, stage: 'control-ready' })
        throw error
      }
      if (!asset.arkTxId || !asset.assetId)
        throw new Error(translations[getActiveLanguage()].send.errorSendingTransaction)
      save({ ...pending, stage: 'asset-ready', asset })
    }
    onComplete(pending)
    clearPendingAssetMint()
    return pending
  })
}
