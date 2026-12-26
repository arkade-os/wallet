// @vitest-environment node
import {
  ConditionWitness,
  Proof,
  setArkPsbtField,
  SingleKey,
  Transaction,
  verifyTapscriptSignatures,
  VtxoScript,
  VtxoTaprootTree,
  type SignRequest,
} from '@arkade-os/sdk'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { _DebugPSBT, p2tr, p2wpkh, Script, SigHash, taprootNumsKey } from '@scure/btc-signer'
import { tapLeafHash } from '@scure/btc-signer/payment.js'
import { taprootTweakPubkey } from '@scure/btc-signer/utils.js'
import { describe, expect, it } from 'vitest'
import { addSignatures, prepareSigning, signaturesFromPsbts } from '../../../lib/signers/prepare'
import { SignerError } from '../../../lib/signers/types'
import { secretOf } from './fakes'
import { contract, leaves, operatorKey, ownKey, preimage, spending, transaction, type Input } from './spends'

const publicKey = secp256k1.getPublicKey(secretOf(7))
const software = SingleKey.fromPrivateKey(secretOf(7))
const operator = SingleKey.fromPrivateKey(secretOf(8))
const stranger = new VtxoScript([Script.encode([schnorr.getPublicKey(secretOf(9)), 'CHECKSIG'])])
const strangers = spending(stranger.scripts[0], 1_000n, stranger)

const slotsOf = (tx: Transaction, inputIndexes?: number[]) =>
  prepareSigning([{ tx, inputIndexes }], publicKey).job.slots

/** The whole way with a device that signs whatever it gets. */
function sign(tx: Transaction, inputIndexes?: number[]): Transaction {
  const prepared = prepareSigning([{ tx, inputIndexes }], publicKey)
  const signatures = prepared.job.slots.map(({ digest }) => schnorr.sign(digest, secretOf(7)))
  return addSignatures(prepared, publicKey, signatures)[0]
}

/** Every byte of the PSBT apart from the random part of its signatures. */
function withoutSignatures(tx: Transaction): string {
  const signatures = Array.from({ length: tx.inputsLength }, (_, index) => tx.getInput(index).tapScriptSig ?? []).flat()
  return signatures.reduce(
    (psbt, [, signature]) => psbt.replace(hex.encode(signature.slice(0, 64)), '-'),
    hex.encode(tx.toPSBT()),
  )
}

/** Signed as well as the software wallet does it, and good for the check that the SDK makes. */
async function expectSigned(signed: Transaction, tx: Transaction, inputs: number[], sighash: number = SigHash.DEFAULT) {
  for (const input of inputs) verifyTapscriptSignatures(signed, input, [hex.encode(ownKey)], [], [sighash])
  expect(withoutSignatures(signed)).toBe(withoutSignatures(await software.sign(tx)))
}

const ownershipProof = () =>
  Proof.create('who owns this', [
    { txid: secretOf(1), index: 0, ...spending(leaves.multisig) },
    { txid: secretOf(1), index: 1, sequence: 144, ...spending(leaves['csv-multisig'], 2_000n) },
  ])

describe('what is signed', () => {
  const kinds = Object.keys(leaves) as (keyof typeof leaves)[]
  const cases = kinds.flatMap((kind) => [2, 3].flatMap((v) => [SigHash.DEFAULT, SigHash.ALL].map((s) => [kind, v, s])))

  it.each(cases as [keyof typeof leaves, number, number][])(
    'signs a %s leaf in version %i with sighash %i like the software wallet',
    async (kind, version, sighashType) => {
      const tx = transaction(version, [{ ...spending(leaves[kind]), sighashType }])
      const signed = sign(tx)
      await expectSigned(signed, tx, [0], sighashType)
      const [[{ leafHash }, signature]] = signed.getInput(0).tapScriptSig!
      expect(leafHash).toEqual(tapLeafHash(leaves[kind]))
      expect(signature.slice(64)).toEqual(sighashType === SigHash.ALL ? Uint8Array.of(1) : new Uint8Array())
      expect(slotsOf(tx)).toMatchObject([{ needs: 'tapscript', source: { psbt: 0, input: 0, leafHash } }])
    },
  )

  it('signs every input with its key and leaves those of others alone', async () => {
    const own = [spending(leaves.multisig), spending(leaves['csv-multisig'], 0n)]
    const tx = transaction(3, [own[0], strangers, own[1], { ...strangers, sighashType: SigHash.ALL_ANYONECANPAY }])
    const signed = sign(tx)
    for (const input of [0, 2]) verifyTapscriptSignatures(signed, input, [hex.encode(ownKey)])
    for (const input of [1, 3]) expect(signed.getInput(input)).toEqual(tx.getInput(input))
  })

  it('signs only the inputs that were asked for', () => {
    const tx = transaction(3, [spending(leaves.multisig), spending(leaves.multisig), strangers])
    const signed = sign(tx, [1, 1])
    verifyTapscriptSignatures(signed, 1, [hex.encode(ownKey)])
    expect(signed.getInput(0)).toEqual(tx.getInput(0))
    expect(slotsOf(tx, [])).toEqual([])
  })

  it('knows a proof of ownership by its worthless first input', async () => {
    const proof = ownershipProof()
    await expectSigned(sign(proof), proof, [0, 1, 2], SigHash.ALL)
    expect(slotsOf(proof).map(({ needs }) => needs)).toEqual(Array(3).fill('ownership-proof'))
    const worthless = { ...spending(leaves.multisig, 0n), sighashType: SigHash.ALL }
    expect(slotsOf(transaction(3, [worthless]))).toMatchObject([{ needs: 'tapscript' }])
    expect(slotsOf(transaction(2, [{ ...worthless, sighashType: undefined }]))).toMatchObject([{ needs: 'tapscript' }])
  })

  it('asks for one signature when a script has two places in the tree', () => {
    const { multisig, 'csv-multisig': exit } = leaves
    const twice = new VtxoScript([multisig, exit, multisig])
    const tx = transaction(3, [{ ...spending(multisig, 1_000n, twice), tapLeafScript: twice.leaves }])
    expect(tx.getInput(0).tapLeafScript).toHaveLength(3)
    expect(slotsOf(tx)).toHaveLength(2)
    verifyTapscriptSignatures(sign(tx), 0, [hex.encode(ownKey)])
  })

  it('gives the device the PSBTs without the new signatures', () => {
    const txs = [transaction(3, [spending(leaves.multisig)]), ownershipProof()]
    const { job } = prepareSigning(
      txs.map((tx) => ({ tx })),
      publicKey,
    )
    expect(job.psbts).toEqual(txs.map((tx) => tx.toPSBT()))
    expect(job.slots.map(({ source }) => source.psbt)).toEqual([0, 1, 1, 1])
  })
})

describe('what was there before', () => {
  it('keeps the signatures of others and all unknown fields, byte for byte', async () => {
    const proof = ownershipProof()
    setArkPsbtField(proof, 1, VtxoTaprootTree, contract.encode())
    setArkPsbtField(proof, 1, ConditionWitness, [preimage])
    const unknown: [{ type: number; key: Uint8Array }, Uint8Array][] = [[{ type: 0xf0, key: secretOf(3) }, secretOf(4)]]
    proof.addOutput({ script: contract.pkScript, amount: 0n, unknown })
    const tx = await operator.sign(proof)
    const before = _DebugPSBT.decode(tx.toPSBT()).items
    const after = _DebugPSBT.decode(sign(tx).toPSBT()).items
    expect(before[0]).toHaveProperty('09')
    expect(after.map((fields, map) => ({ ...fields, ...before[map] }))).toEqual(after)
    const added = after.map((fields, map) => Object.keys(fields).filter((name) => !(name in before[map])))
    const signature = (leaf: Uint8Array) => [`14${hex.encode(ownKey)}${hex.encode(tapLeafHash(leaf))}`]
    const [spend, exit] = [signature(leaves.multisig), signature(leaves['csv-multisig'])]
    expect(added).toEqual([[], spend, spend, exit, [], []])
  })

  it('changes nothing in the transaction of the caller', () => {
    const tx = transaction(3, [spending(leaves.multisig)])
    const before = tx.toPSBT()
    sign(tx)
    expect(tx.toPSBT()).toEqual(before)
  })

  it('checks its own signature and does not make it again', async () => {
    const tx = transaction(3, [spending(leaves.multisig), spending(leaves['csv-multisig'])])
    const half = await software.sign(tx, [0])
    expect(slotsOf(half)).toMatchObject([{ source: { input: 1 } }])
    const signed = sign(half)
    expect(signed.getInput(0)).toEqual(half.getInput(0))
    expect(sign(signed).toPSBT()).toEqual(signed.toPSBT())
  })

  it('skips an input that is finished', async () => {
    const tx = transaction(3, [spending(leaves['csv-multisig']), spending(leaves.multisig)])
    const half = await software.sign(tx, [0])
    half.finalizeIdx(0)
    expect(slotsOf(half)).toMatchObject([{ source: { input: 1 } }])
    expect(() => slotsOf(half, [0])).toThrow(SignerError)
  })
})

describe('what is refused before the device is asked', () => {
  const leafHash = tapLeafHash(leaves.multisig)
  const spend = spending(leaves.multisig)
  const signedWith = (signature: Uint8Array, sighashType?: number) =>
    transaction(3, [{ ...spend, sighashType, tapScriptSig: [[{ pubKey: ownKey, leafHash }, signature]] }])
  const unchecked = (input: Input) => transaction(3, [input], { disableScriptCheck: true })

  /** A tree of one leaf, made by hand because the library builds none with an unknown opcode. */
  function only(script: Uint8Array) {
    const internalKey = taprootNumsKey()
    const [key, parity] = taprootTweakPubkey(internalKey, tapLeafHash(script))
    const control = { version: 0xc0 | parity, internalKey, merklePath: [] }
    const tapLeafScript: Input['tapLeafScript'] = [[control, Uint8Array.of(...script, 0xc0)]]
    return { witnessUtxo: coinOf(Uint8Array.of(0x51, 0x20, ...key)), tapLeafScript }
  }
  const separated = Script.encode([ownKey, 'CHECKSIGVERIFY', 'CODESEPARATOR', operatorKey, 'CHECKSIG'])
  const unknown = Uint8Array.of(...leaves.multisig, 0xfe)
  const future = p2tr(taprootNumsKey(), { script: leaves.multisig, leafVersion: 0xc2 }, undefined, true)
  const ownSignature = schnorr.sign(slotsOf(transaction(3, [spend]))[0].digest, secretOf(7))
  const coinOf = (script: Uint8Array) => ({ script, amount: 1_000n })
  const keyPath = { witnessUtxo: coinOf(p2tr(ownKey).script), tapInternalKey: ownKey }

  it.each<[string, string, Transaction, number[]?]>([
    ['ANYONECANPAY', 'sighash 129', transaction(3, [{ ...spend, sighashType: SigHash.ALL_ANYONECANPAY }])],
    ['sighash NONE', 'sighash 2', transaction(3, [{ ...spend, sighashType: SigHash.NONE }])],
    ['sighash SINGLE', 'sighash 3', transaction(3, [{ ...spend, sighashType: SigHash.SINGLE }])],
    ['the key path', 'Key path', transaction(3, [keyPath, spend])],
    ['OP_CODESEPARATOR', 'OP_CODESEPARATOR', transaction(3, [only(separated)])],
    ['an unknown opcode', 'opcode', transaction(3, [only(unknown)])],
    ['another leaf version', 'Leaf version', transaction(3, [{ ...future, witnessUtxo: coinOf(future.script) }])],
    ['an input without its prevout', 'what it spends', transaction(3, [{ ...spend, witnessUtxo: undefined }])],
    ['another input without one', 'what it spends', transaction(3, [spend, { ...strangers, witnessUtxo: undefined }])],
    ['a prevout without taproot', 'P2TR', unchecked({ ...spend, witnessUtxo: coinOf(p2wpkh(publicKey).script) })],
    ['a leaf of another prevout', 'commitment', unchecked({ ...spend, witnessUtxo: coinOf(stranger.pkScript) })],
    ['an input of somebody else', 'nothing to sign', transaction(3, [spend, strangers]), [0, 1]],
    ['an input that does not exist', 'Wrong input', transaction(3, [spend]), [1]],
    ['a wrong signature of our key', 'wrong signature', signedWith(schnorr.sign(secretOf(1), secretOf(7)))],
    ['our signature for another sighash', 'another sighash', signedWith(ownSignature, SigHash.ALL)],
    ['our signature with a needless 00', 'another sighash', signedWith(Uint8Array.of(...ownSignature, 0))],
  ])('refuses %s', (_, reason, tx, inputIndexes) => {
    const requests: SignRequest[] = [{ tx: transaction(3, [spend]) }, { tx, inputIndexes }]
    const cause = expect.objectContaining({ message: expect.stringContaining(reason) })
    expect(() => prepareSigning(requests, publicKey)).toThrow(expect.objectContaining({ kind: 'unsupported', cause }))
  })
})

describe('signatures of a device that returns PSBTs', () => {
  const txs = [
    transaction(3, [spending(leaves.multisig), strangers, spending(leaves['cltv-multisig'])]),
    ownershipProof(),
  ]
  const { job } = prepareSigning(
    txs.map((tx) => ({ tx })),
    publicKey,
  )
  const signedBy = async (key: SingleKey) => Promise.all(txs.map(async (tx) => (await key.sign(tx)).toPSBT()))

  it('takes ours, for each slot in its order', async () => {
    const both = await Promise.all(
      (await signedBy(operator)).map(async (psbt) => software.sign(Transaction.fromPSBT(psbt))),
    )
    const signatures = signaturesFromPsbts(
      job,
      both.map((tx) => tx.toPSBT()),
      publicKey,
    )
    expect(signatures.map(({ length }) => length)).toEqual(Array(5).fill(64))
    job.slots.forEach(({ digest }, place) => expect(schnorr.verify(signatures[place], digest, ownKey)).toBe(true))
  })

  it.each<[string, (psbts: Uint8Array[]) => Uint8Array[] | Promise<Uint8Array[]>]>([
    ['nothing', () => []],
    ['the PSBTs as they were', () => job.psbts],
    ['the signatures of another key', () => signedBy(operator)],
    ['something that is no PSBT', () => [secretOf(1), secretOf(1)]],
    ['the PSBTs in another order', (psbts) => psbts.toReversed()],
    ['a signature for another sighash', (psbts) => [psbts[0], withoutLastByte(psbts[1])]],
  ])('refuses a device that returns %s', async (_, answer) => {
    const signed = await answer(await signedBy(software))
    expect(() => signaturesFromPsbts(job, signed, publicKey)).toThrow(
      expect.objectContaining({ kind: 'invalid-result', cause: expect.any(Error) }),
    )
  })

  function withoutLastByte(psbt: Uint8Array): Uint8Array {
    const tx = Transaction.fromPSBT(psbt)
    const [[owner, signature]] = tx.getInput(0).tapScriptSig!
    const changed = Transaction.fromPSBT(txs[1].toPSBT())
    changed.updateInput(0, { tapScriptSig: [[owner, signature.slice(0, 64)]] })
    return changed.toPSBT()
  }
})
