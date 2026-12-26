import {
  canRecoverOnchain,
  DELEGATION_EXPIRES_KEY,
  DELEGATION_STATUS_KEY,
  deriveDescriptorLeafPubKey,
  ExecutorContractHandler,
  toXOnlySignerHex,
  type IWallet,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'
import type { OperatorInfo } from '../providers/operator'
import type { Vtxo } from './types'

/** Match the SDK's renewal fallback. A missing, stale or unreadable watch must leave the reminder on. */
export async function reminderVtxos(vtxos: Vtxo[], wallet: IWallet, operator: OperatorInfo): Promise<Vtxo[]> {
  if (!vtxos.length || !operator.signerPubkey || !operator.dust) return vtxos
  try {
    const contracts = await (await wallet.getContractManager()).getContracts({ type: ['executor'] })
    if (!contracts.length) return vtxos
    const owner = hex.encode(await wallet.identity.xOnlyPublicKey())
    const signer = toXOnlySignerHex(operator.signerPubkey)
    const now = new Date()
    const covered = new Map<string, { fee: bigint; halfWindowMs: number }>()
    for (const { script, params, metadata } of contracts) {
      if (params.template !== 'renewal' || metadata?.[DELEGATION_STATUS_KEY] !== 'active') continue
      const expiry = metadata[DELEGATION_EXPIRES_KEY]
      if (typeof expiry === 'number' && expiry > 0 && expiry * 1000 <= now.getTime()) continue
      if (toXOnlySignerHex(params.serverPubKey) !== signer) continue
      const key = params.owner.slice(2).toLowerCase()
      const descriptor = metadata.signingDescriptor
      if (
        key !== owner &&
        (typeof descriptor !== 'string' || hex.encode(deriveDescriptorLeafPubKey(descriptor)) !== key)
      )
        continue
      if (hex.encode(ExecutorContractHandler.createScript(params).pkScript) !== script) continue
      covered.set(script, { fee: BigInt(params.maxFee), halfWindowMs: Number(params.renewalWindow) * 500 })
    }

    return vtxos.filter((coin) => {
      const watch = covered.get(coin.script)
      if (!watch || !coin.expiresAt || BigInt(coin.value) <= watch.fee + operator.dust) return true
      if (canRecoverOnchain(coin, { timestamp: now })) return true
      return coin.expiresAt.getTime() - now.getTime() <= watch.halfWindowMs
    })
  } catch {
    return vtxos
  }
}
