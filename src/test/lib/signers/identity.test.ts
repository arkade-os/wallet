// @vitest-environment node
import { Buffer } from 'node:buffer'
import {
  buildOffchainTx,
  claimWithPreimageIdentity,
  ConditionWitness,
  CSVMultisigTapscript,
  getArkPsbtFields,
  isBatchSignable,
  isDeterministicSigner,
  isHDDeterministicSignCapable,
  isSigningIdentity,
  provisionClaimSecret,
  SingleKey,
  StaticDescriptorProvider,
  Transaction,
  verifyTapscriptSignatures,
  type IWallet,
} from '@arkade-os/sdk'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signerIdentity } from '../../../lib/signers/identity'
import { createSignerLink } from '../../../lib/signers/link'
import type { SignerDriver } from '../../../lib/signers/types'
import { fakeCard, fakeDevice, recordOf, secretOf } from './fakes'
import { contract, leaves, operatorKey, ownKey, preimage, spending, transaction } from './spends'

const software = SingleKey.fromPrivateKey(secretOf(7))
const kinds: SignerDriver['signs'][] = ['digest', 'transaction', 'bundle']

beforeEach(() => {
  vi.stubGlobal('window', { __ARKADE_NATIVE__: { version: 1, platform: 'android' } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function setup(options: Parameters<typeof fakeDevice>[0] = {}) {
  const device = fakeDevice({ pin: false, ...options })
  const link = createSignerLink({ driver: device.driver, network: 'regtest' })
  link.adopt(recordOf(device.card!))
  const publicKey = secp256k1.getPublicKey(device.card!.secret!)
  const identity = signerIdentity(link, publicKey, 'wallet')
  return { device, link, identity, publicKey, pay: <T>(work: () => Promise<T>) => link.run('Pay 21 sats', work) }
}

const payment = () => transaction(3, [spending(leaves.multisig), spending(leaves['csv-multisig'])])

function expectSigned(tx: Transaction, inputs = tx.inputsLength) {
  for (let input = 0; input < inputs; input++) verifyTapscriptSignatures(tx, input, [hex.encode(ownKey)])
}

describe('what the SDK finds in the identity', () => {
  it('has these abilities and no others', () => {
    const { identity } = setup()
    const names = ['compressedPublicKey', 'sign', 'signMessage', 'signMultiple', 'signerSession', 'xOnlyPublicKey']
    expect(Object.keys(identity).sort()).toEqual(names)
    expect(isSigningIdentity(identity)).toBe(true)
    expect(isBatchSignable(identity)).toBe(true)
    expect(isDeterministicSigner(identity)).toBe(false)
    expect(isHDDeterministicSignCapable(identity)).toBe(false)
  })

  it('makes the SDK keep the secret of a swap, because this key cannot make it again', async () => {
    const { device, identity } = setup()
    const secret = await provisionClaimSecret({ identity } as unknown as IWallet)
    expect(secret).toMatchObject({ mustPersistPreimage: true, pubkey: ownKey })
    expect(secret.preimageSalt).toBeUndefined()
    expect(device.log).toEqual([])
  })

  it('works for a wallet with one fixed descriptor', async () => {
    const { device, identity, pay } = setup({ signs: 'bundle' })
    const provider = await StaticDescriptorProvider.create(identity)
    const descriptor = `tr(${hex.encode(ownKey)})`
    expect(provider.isOurs(descriptor)).toBe(true)
    const requests = [1, 2].map(() => ({ descriptor, tx: payment(), inputIndexes: [0, 1] }))
    const signed = await pay(() => provider.signWithDescriptor(requests))
    signed.forEach((tx) => expectSigned(tx))
    expect(device.jobs).toHaveLength(1)
  })

  it('gives the full key with its parity, and only copies of it', async () => {
    const { identity, publicKey } = setup({ card: fakeCard({ secret: secretOf(1) }) })
    const expected = hex.encode(publicKey)
    expect(expected).toMatch(/^03/)
    const shared = Buffer.from(publicKey)
    const fromBuffer = signerIdentity(setup().link, shared, 'wallet')
    shared.fill(0)
    for (const { compressedPublicKey, xOnlyPublicKey } of [identity, fromBuffer]) {
      ;(await compressedPublicKey()).fill(0)
      ;(await xOnlyPublicKey()).fill(0)
      expect(hex.encode(await compressedPublicKey())).toBe(expected)
      expect(hex.encode(await xOnlyPublicKey())).toBe(expected.slice(2))
    }
  })

  it('signs trees with a new software key each time', async () => {
    const { device, identity } = setup()
    const [one, other] = await Promise.all([1, 2].map(() => identity.signerSession().getPublicKey()))
    expect(one).toHaveLength(33)
    expect(one).not.toEqual(other)
    expect(device.log).toEqual([])
  })
})

describe('signing', () => {
  it.each(kinds)('signs with a device that gets one %s at a time', async (signs) => {
    const { identity, pay } = setup({ signs })
    const txs = [payment(), payment()]
    const signed = await pay(() => identity.signMultiple(txs.map((tx) => ({ tx }))))
    signed.forEach((tx) => expectSigned(tx))
    expect(signed.map(({ id }) => id)).toEqual(txs.map(({ id }) => id))
    expectSigned(await pay(() => identity.sign(txs[0], [0])), 1)
  })

  it('makes one job with four signatures for a payment of two coins', async () => {
    const { device, identity, pay } = setup({ signs: 'bundle' })
    const unroll = CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [operatorKey] })
    const coins = [1, 2].map((fill) => ({
      txid: hex.encode(secretOf(fill)),
      vout: 0,
      value: 1_000,
      tapLeafScript: contract.findLeaf(hex.encode(leaves.multisig)),
      tapTree: contract.encode(),
    }))
    const outputs = [{ script: contract.pkScript, amount: 2_000n }]
    const { arkTx, checkpoints } = buildOffchainTx(coins, outputs, unroll)
    const requests = [{ tx: arkTx, inputIndexes: [0, 1] }, ...checkpoints.map((tx) => ({ tx, inputIndexes: [0] }))]
    const signed = await pay(() => identity.signMultiple(requests))
    expect(device.jobs.map(({ slots, psbts }) => [slots.length, psbts!.length])).toEqual([[4, 3]])
    signed.forEach((tx) => expectSigned(tx))
    expect(signed.map(({ id }) => id)).toEqual(requests.map(({ tx }) => tx.id))
  })

  it('claims a swap with its preimage', async () => {
    const { identity, pay } = setup()
    const claim = claimWithPreimageIdentity(identity, preimage)
    const signed = await pay(() => claim.sign(transaction(3, [spending(leaves['condition-multisig'])])))
    expectSigned(signed)
    expect(getArkPsbtFields(signed, 0, ConditionWitness)).toEqual([[preimage]])
  })

  it('signs a hash with ECDSA, and no other message', async () => {
    const { device, identity, pay } = setup()
    await expect(identity.signMessage(secretOf(5), 'schnorr')).rejects.toMatchObject({ kind: 'unsupported' })
    await expect(identity.signMessage(new Uint8Array(31), 'ecdsa')).rejects.toMatchObject({ kind: 'unsupported' })
    expect(device.log).toEqual([])
    const signature = await pay(() => identity.signMessage(secretOf(5), 'ecdsa'))
    expect(signature).toEqual(await software.signMessage(secretOf(5), 'ecdsa'))
  })

  it('signs what it was asked for, also if the caller changes that in the meantime', async () => {
    const { identity, pay } = setup()
    const hash = Buffer.from(secretOf(5))
    const inputIndexes = [0]
    const tx = payment()
    const [signature, signed] = await pay(() => {
      const work = Promise.all([identity.signMessage(hash, 'ecdsa'), identity.sign(tx, inputIndexes)])
      hash.fill(0)
      inputIndexes[0] = 1
      return work
    })
    expect(signature).toEqual(await software.signMessage(secretOf(5), 'ecdsa'))
    expectSigned(signed, 1)
    expect(signed.getInput(1).tapScriptSig).toBeUndefined()
  })

  it('asks as the one it was made for', async () => {
    const { link, publicKey, pay } = setup()
    const swaps = signerIdentity(link, publicKey, 'swaps')
    await expect(pay(() => swaps.sign(payment()))).rejects.toMatchObject({ kind: 'refused' })
  })
})

describe('all or nothing', () => {
  it('needs no device for a transaction of somebody else', async () => {
    const { device, link } = setup()
    const other = signerIdentity(link, secp256k1.getPublicKey(secretOf(9)), 'wallet')
    const tx = payment()
    expect((await other.sign(tx)).toPSBT()).toEqual(tx.toPSBT())
    expect(device.log).toEqual([])
  })

  it('asks the device for nothing if one of the transactions cannot be signed', async () => {
    const { device, identity, pay } = setup()
    const requests = [{ tx: payment() }, { tx: payment(), inputIndexes: [2] }]
    await expect(pay(() => identity.signMultiple(requests))).rejects.toMatchObject({ kind: 'unsupported' })
    expect(device.log).toEqual([])
  })

  it('returns nothing if one signature is wrong', async () => {
    const { device, identity, pay } = setup()
    const txs = [payment(), payment()]
    const before = txs.map((tx) => tx.toPSBT())
    device.alter = (signatures) => (device.jobs.length < 4 ? signatures : [new Uint8Array(64)])
    const signing = pay(() => identity.signMultiple(txs.map((tx) => ({ tx }))))
    await expect(signing).rejects.toMatchObject({ kind: 'invalid-result' })
    expect(txs.map((tx) => tx.toPSBT())).toEqual(before)
  })

  /** The same inputs and signatures, but it pays somebody else. */
  function redirected(tx: Transaction): Transaction {
    const other = Transaction.fromPSBT(tx.toPSBT())
    other.updateOutput(0, { script: Uint8Array.of(0x51, 0x20, ...operatorKey) }, true)
    expect(other.id).not.toBe(tx.id)
    return other
  }

  it.each(kinds.slice(1))('refuses a device that signs another transaction (%s)', async (signs) => {
    const { device, identity, pay } = setup({ signs })
    device.signTx = (tx, key) => key.sign(redirected(tx))
    await expect(pay(() => identity.sign(payment()))).rejects.toMatchObject({ kind: 'invalid-result' })
  })

  it.each(kinds.slice(1))('takes nothing but its signatures from a device that adds more (%s)', async (signs) => {
    const { device, identity, pay } = setup({ signs })
    device.signTx = async (tx, key) => {
      const answer = redirected(await key.sign(tx))
      const [[{ leafHash }, signature]] = answer.getInput(0).tapScriptSig!
      answer.updateInput(0, { tapScriptSig: [[{ pubKey: operatorKey, leafHash }, signature]] })
      return answer
    }
    const tx = payment()
    const signed = await pay(() => identity.sign(tx))
    expectSigned(signed)
    expect(signed.id).toBe(tx.id)
    expect(signed.getInput(0).tapScriptSig).toHaveLength(1)
  })
})
