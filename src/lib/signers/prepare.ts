import { Transaction, type SignRequest } from '@arkade-os/sdk'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { Script, SigHash } from '@scure/btc-signer'
import { tapLeafHash } from '@scure/btc-signer/payment.js'
import { equalBytes } from '@scure/btc-signer/utils.js'
import { SignerError, type SignatureSlot, type SigningJob } from './types'

const LEAF_VERSION = 0xc0

type Input = ReturnType<Transaction['getInput']>
type Slot = Required<SignatureSlot>
type PreparedSigning = { txs: Transaction[]; job: { slots: Slot[]; psbts: Uint8Array[] } }

/** Everything that we refuse is refused here, before the user is asked for the device. `txs` are copies. */
export function prepareSigning(requests: readonly SignRequest[], publicKey: Uint8Array): PreparedSigning {
  try {
    const txs = requests.map(({ tx }) => Transaction.fromPSBT(tx.toPSBT(), { disableScriptCheck: false }))
    const slots = txs.flatMap((tx, psbt) => slotsOf(tx, psbt, publicKey.slice(1), requests[psbt].inputIndexes))
    return { txs, job: { slots, psbts: txs.map((tx) => tx.toPSBT()) } }
  } catch (cause) {
    throw new SignerError('unsupported', undefined, { cause })
  }
}

/** Without `indexes` the inputs of others are skipped. One with our key that we cannot sign is always an error. */
function slotsOf(tx: Transaction, psbt: number, key: Uint8Array, indexes?: readonly number[]): Slot[] {
  const inputs = Array.from({ length: tx.inputsLength }, (_, index) => tx.getInput(index))
  const prevouts = inputs.flatMap(({ witnessUtxo }) => witnessUtxo ?? [])
  const scripts = prevouts.map(({ script }) => script)
  const amounts = prevouts.map(({ amount }) => amount)
  const slots: Slot[] = []
  for (const index of new Set(indexes ?? inputs.keys())) {
    const input = tx.getInput(index)
    const { sighashType: sighash = SigHash.DEFAULT } = input
    const leaves = ownLeaves(input, key)
    if (!leaves.length && indexes) throw new Error(`Input ${index} has nothing to sign for this key`)
    for (const script of leaves) {
      if (sighash !== SigHash.DEFAULT && sighash !== SigHash.ALL) throw new Error(`Input ${index}: sighash ${sighash}`)
      if (prevouts.length !== inputs.length) throw new Error('An input does not say what it spends')
      const digest = tx.preimageWitnessV1(index, scripts, sighash, amounts, undefined, script, LEAF_VERSION)
      const leafHash = tapLeafHash(script, LEAF_VERSION)
      const signature = ownSignature(input, key, leafHash)
      if (signature && !schnorr.verify(signature, digest, key)) throw new Error(`Input ${index}: wrong signature`)
      if (signature) continue
      const proof = tx.version === 2 && amounts[0] === 0n && sighash === SigHash.ALL
      slots.push({ needs: proof ? 'ownership-proof' : 'tapscript', digest, source: { psbt, input: index, leafHash } })
    }
  }
  return slots
}

/** The scripts that need our signature. No key path: Arkade never uses it, and a device signs with its key as it is. */
function ownLeaves({ finalScriptSig, finalScriptWitness, tapInternalKey, tapLeafScript = [] }: Input, key: Uint8Array) {
  if (finalScriptSig?.length || finalScriptWitness?.length) return []
  if (tapInternalKey && equalBytes(tapInternalKey, key)) throw new Error('Key path')
  // A Set, because one script can have two places in the tree.
  const leaves = [...new Set(tapLeafScript.map(([, leaf]) => hex.encode(leaf)))]
  return leaves
    .filter((leaf) => leaf.includes(hex.encode(key)))
    .map((leaf) => {
      const script = hex.decode(leaf.slice(0, -2))
      if (!leaf.endsWith(LEAF_VERSION.toString(16))) throw new Error('Leaf version')
      if (Script.decode(script).includes('CODESEPARATOR')) throw new Error('OP_CODESEPARATOR')
      return script
    })
}

/** What a signature has after its 64 bytes. */
const suffixOf = (sighash: number = SigHash.DEFAULT): number[] => (sighash === SigHash.DEFAULT ? [] : [sighash])

/** The 64 bytes of our signature for this leaf. It has to be for the sighash of the input. */
function ownSignature({ sighashType, tapScriptSig = [] }: Input, key: Uint8Array, leafHash: Uint8Array) {
  const [, signature] =
    tapScriptSig.find(([owner]) => equalBytes(owner.pubKey, key) && equalBytes(owner.leafHash, leafHash)) ?? []
  if (signature && signature[64] !== suffixOf(sighashType)[0]) throw new Error('Signature for another sighash')
  return signature?.slice(0, 64)
}

/** Takes only a complete set of checked signatures. */
export function addSignatures(
  { txs, job }: PreparedSigning,
  publicKey: Uint8Array,
  signatures: readonly Uint8Array[],
): Transaction[] {
  job.slots.forEach(({ source: { psbt, input, leafHash } }, place) => {
    const signature = Uint8Array.of(...signatures[place], ...suffixOf(txs[psbt].getInput(input).sighashType))
    txs[psbt].updateInput(input, { tapScriptSig: [[{ pubKey: publicKey.slice(1), leafHash }, signature]] })
  })
  return txs
}

/** For a driver whose device signs PSBTs: `signed` are the answers to `job.psbts`. Only our signatures leave them. */
export function signaturesFromPsbts(
  { slots, psbts = [] }: SigningJob,
  signed: readonly Uint8Array[],
  publicKey: Uint8Array,
): Uint8Array[] {
  try {
    const [asked, answers] = [psbts, signed].map((list) => list.map((psbt) => Transaction.fromPSBT(psbt)))
    return slots.map(({ source }) => {
      const { psbt, input, leafHash } = source!
      const { sighashType } = asked[psbt].getInput(input)
      const signature = ownSignature({ ...answers[psbt].getInput(input), sighashType }, publicKey.slice(1), leafHash)
      if (!signature) throw new Error(`Input ${input} came back without a signature`)
      return signature
    })
  } catch (cause) {
    throw new SignerError('invalid-result', undefined, { cause })
  }
}
