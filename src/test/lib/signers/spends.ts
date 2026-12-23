import {
  CLTVMultisigTapscript,
  ConditionMultisigTapscript,
  CSVMultisigTapscript,
  MultisigTapscript,
  P2A,
  Transaction,
  VtxoScript,
} from '@arkade-os/sdk'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { Script } from '@scure/btc-signer'
import { hash160 } from '@scure/btc-signer/utils.js'
import { secretOf } from './fakes'

/** The key of `fakeCard()` as it is in a leaf, and that of the operator. */
export const ownKey = schnorr.getPublicKey(secretOf(7))
export const operatorKey = schnorr.getPublicKey(secretOf(8))
export const preimage = secretOf(9)

const pubkeys = [ownKey, operatorKey]
const conditionScript = Script.encode(['SIZE', 32, 'EQUALVERIFY', 'HASH160', hash160(preimage), 'EQUAL'])

/** Every kind of leaf that an Arkade wallet or swap spends. */
export const leaves = {
  multisig: MultisigTapscript.encode({ pubkeys }).script,
  'csv-multisig': CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 144n }, pubkeys: [ownKey] }).script,
  'cltv-multisig': CLTVMultisigTapscript.encode({ absoluteTimelock: 500n, pubkeys }).script,
  'condition-multisig': ConditionMultisigTapscript.encode({ conditionScript, pubkeys }).script,
}
export const contract = new VtxoScript(Object.values(leaves))

export type Input = Parameters<Transaction['addInput']>[0]

/** An input that spends `script`, out of the tree of `inside`. */
export const spending = (script: Uint8Array, amount = 1_000n, inside = contract) => ({
  witnessUtxo: { script: inside.pkScript, amount },
  tapLeafScript: [inside.findLeaf(hex.encode(script))],
})

export function transaction(version: number, inputs: Input[], options = {}): Transaction {
  const tx = new Transaction({ version, lockTime: 500, ...options })
  tx.addOutput({ script: contract.pkScript, amount: 1_000n })
  tx.addOutput(P2A)
  inputs.forEach((input, index) => tx.addInput({ txid: secretOf(1), index, sequence: 144, ...input }))
  return tx
}
