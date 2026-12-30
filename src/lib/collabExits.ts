import { ArkAddress, type CollabExitStatus, type ServiceWorkerWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { consoleError } from './logs'
import {
  readAllTransactionActivityMetadata,
  saveTransactionActivityMetadata,
  type TransactionActivityMetadata,
} from './storage'
import type { Vtxo } from './types'

/** An onchain send the Executor completes, stored under the txid that funded its contract. */
export interface CollabExit {
  /** The contract the send funded: with the funding txid, what the SDK needs to report the outcome. */
  address: string
  /** `returned`: the Executor did not exit the coin and the wallet took it back. */
  status: CollabExitStatus['status']
  /** The batch that paid the recipient, or the transaction that took the coin back. */
  txid?: string
}

type Metadata = Record<string, TransactionActivityMetadata>

const pendingExits = (metadata: Metadata): [string, CollabExit][] =>
  Object.entries(metadata).flatMap(([fundingTxid, { collabExit }]): [string, CollabExit][] =>
    collabExit?.status === 'pending' ? [[fundingTxid, collabExit]] : [],
  )

/** Where the SDK's contract row keeps the L1 address an exit pays, which is also what marks the row as an exit's. The
 *  SDK does not export the key. */
const DESTINATION_KEY = 'collabExitDestination'

/** Record the exits the wallet holds a coin of but no record: the page closed before the send returned, the write
 *  failed, or the wallet was restored, which brings back the SDK's contract row but not this device's metadata.
 *  Live coins only: the SDK cannot always tell how a restored contract's older coins ended. Never throws. */
export const adoptCollabExits = async (
  wallet: Pick<ServiceWorkerWallet, 'getContractManager'>,
  coins: Vtxo[],
): Promise<void> => {
  const script = [...new Set(coins.flatMap((coin) => coin.script || []))]
  if (script.length === 0) return
  try {
    const contracts = await (await wallet.getContractManager()).getContracts({ script })
    const metadata = readAllTransactionActivityMetadata()
    for (const { script, address, metadata: row } of contracts) {
      const destination = row?.[DESTINATION_KEY]
      if (typeof destination !== 'string') continue
      for (const { txid } of coins.filter((coin) => coin.script === script)) {
        if (metadata[txid]?.collabExit?.address === address) continue
        saveTransactionActivityMetadata(txid, { destination, collabExit: { address, status: 'pending' } })
      }
    }
  } catch (err) {
    consoleError(err, 'error looking for unrecorded collaborative exits')
  }
}

/** Ask what became of every exit still pending and store the answers. Reads only the wallet's own records, and
 *  never throws: an exit that cannot be read stays pending until the next reload. */
export const refreshCollabExits = async (wallet: Pick<ServiceWorkerWallet, 'getExecutorManager'>): Promise<void> => {
  const pending = pendingExits(readAllTransactionActivityMetadata())
  if (pending.length === 0) return
  try {
    const executor = await wallet.getExecutorManager()
    if (!executor) return
    await Promise.all(
      pending.map(async ([fundingTxid, { address }]) => {
        try {
          const { status, txid } = await executor.collabExitStatus(address, fundingTxid)
          if (status !== 'pending')
            saveTransactionActivityMetadata(fundingTxid, { collabExit: { address, status, txid } })
        } catch (err) {
          consoleError(err, `error reading the collaborative exit ${fundingTxid}`)
        }
      }),
    )
  } catch (err) {
    consoleError(err, 'error reading the collaborative exits')
  }
}

/** Sats in the contracts of pending exits. The SDK counts them in `total` until the batch lands, but history
 *  already shows them sent. Summed from the coins, so an exit the wallet no longer holds subtracts nothing. */
export const pendingCollabExitSats = (vtxos: Vtxo[], metadata: Metadata): number => {
  const scripts = new Map<string, string>()
  for (const [fundingTxid, { address }] of pendingExits(metadata)) {
    try {
      scripts.set(fundingTxid, hex.encode(ArkAddress.decode(address).pkScript))
    } catch (err) {
      // Stored on the device, so it can be corrupt: that must not fail every reload.
      consoleError(err, `error decoding the contract of the collaborative exit ${fundingTxid}`)
    }
  }
  // By script too: the wallet's own change shares the funding txid.
  return vtxos.reduce((sum, { txid, script, value }) => (script && scripts.get(txid) === script ? sum + value : sum), 0)
}
