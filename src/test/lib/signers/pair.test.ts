// @vitest-environment node
import { decodeTapscript, MnemonicIdentity, P2A, Transaction } from '@arkade-os/sdk'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { HDKey } from '@scure/bip32'
import { entropyToMnemonic, mnemonicToSeedSync } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { SigHash } from '@scure/btc-signer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignerLink } from '../../../lib/signers/link'
import { proveSigner } from '../../../lib/signers/pair'
import {
  parseSignerRecord,
  SignerError,
  type NewSigner,
  type SignerCapability,
  type SignerDriver,
} from '../../../lib/signers/types'
import { fakeCard, fakeDevice, recordOf, secretOf } from './fakes'

const kinds: SignerDriver['signs'][] = ['digest', 'transaction', 'bundle']
const needed: SignerCapability[] = ['tapscript', 'ownership-proof']
const cannotSignAll = 'This device cannot sign everything that Arkade needs. Nothing was saved.'
const otherKey = 'This device holds a different key than expected. Nothing was saved.'

beforeEach(() => {
  vi.stubGlobal('window', { __ARKADE_NATIVE__: { version: 1, platform: 'android' } })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** A device that this app has never seen. Its user types the PIN whenever the app asks for it. */
function setup(options: Parameters<typeof fakeDevice>[0] = {}) {
  const device = fakeDevice(options)
  const link = createSignerLink({ driver: device.driver, network: 'regtest' })
  link.subscribe(() => {
    const { prompt } = link.getSnapshot()
    if (prompt?.kind === 'pin') prompt.submit('1234')
  })
  const pair = (expectedKey?: Uint8Array, create?: NewSigner) =>
    link.run('Connect', () => proveSigner(link, expectedKey), { create })
  const digests = () => device.jobs.flatMap(({ slots }) => slots.map(({ digest }) => hex.encode(digest)))
  const samples = () => device.jobs.flatMap(({ psbts = [] }) => psbts.map((psbt) => Transaction.fromPSBT(psbt)))
  return { device, link, pair, digests, samples }
}

const inputsOf = (tx: Transaction) => Array.from({ length: tx.inputsLength }, (_, index) => tx.getInput(index))
const leavesOf = (tx: Transaction) =>
  inputsOf(tx).map(({ tapLeafScript }) => decodeTapscript(tapLeafScript![0][1].slice(0, -1)).type)

describe('the record', () => {
  it.each(kinds)('has the key of a device that gets one %s at a time, and what it proved', async (signs) => {
    const { device, pair } = setup({ signs })
    const record = await pair()
    const capabilities = signs === 'digest' ? [...needed, 'ecdsa'] : needed
    expect(record).toEqual({ ...recordOf(device.card!), capabilities })
    expect(parseSignerRecord(record)).toBe(record)
  })

  it.each(kinds)('has no ability that the device did not claim (%s)', async (signs) => {
    const without = setup({ signs, capabilities: needed })
    expect((await without.pair()).capabilities).toEqual(needed)
    const withEcdsa = setup({ signs, capabilities: [...needed, 'ecdsa'] })
    expect((await withEcdsa.pair()).capabilities).toEqual([...needed, 'ecdsa'])
    expect(withEcdsa.digests()).toHaveLength(without.digests().length + 1)
  })
})

describe('the samples', () => {
  it.each([
    ['transaction', [4, 1, 2]],
    ['bundle', [7]],
  ] as const)('are every kind of spend for a device that gets one %s at a time', async (signs, slots) => {
    const { device, pair, samples } = setup({ signs })
    await pair()
    expect(device.jobs.map((job) => job.slots.length)).toEqual(slots)
    const [payment, sweep, proof] = samples()
    expect([payment, sweep, proof].map(({ version }) => version)).toEqual([3, 2, 2])
    expect(leavesOf(payment).sort()).toEqual(['cltv-multisig', 'condition-multisig', 'csv-multisig', 'multisig'])
    expect(payment.getOutput(1)).toEqual(P2A)
    expect(leavesOf(sweep)).toEqual(['csv-multisig'])
    expect(inputsOf(proof).map(({ witnessUtxo }) => witnessUtxo!.amount)).toEqual([0n, 1_000n])
    expect(inputsOf(proof).map(({ sighashType }) => sighashType)).toEqual([SigHash.ALL, SigHash.ALL])
  })

  it('are for a device that signs hashes two that nobody else can make, and never a transaction', async () => {
    const random = vi.spyOn(crypto, 'getRandomValues')
    const { device, pair, digests } = setup()
    await pair()
    await pair()
    const tagged = random.mock.results.map(({ value }) =>
      hex.encode(schnorr.utils.taggedHash('Arkade hardware wallet check', value)),
    )
    expect(new Set(digests()).size).toBe(4)
    expect(tagged).toEqual(expect.arrayContaining(digests()))
    expect(device.jobs.flatMap(({ slots }) => slots.map(({ needs }) => needs))).toEqual([
      'tapscript',
      'ecdsa',
      'tapscript',
      'ecdsa',
    ])
  })

  it('spend other coins each time', async () => {
    const { pair, digests } = setup({ signs: 'bundle' })
    await pair()
    await pair()
    expect(new Set(digests()).size).toBe(14)
  })

  it('go on after a card slipped', async () => {
    const { device, pair, digests } = setup({ signs: 'transaction' })
    device.taps.push(1)
    await expect(pair()).resolves.toMatchObject({ publicKey: recordOf(device.card!).publicKey })
    expect(device.log.filter((step) => step === 'open')).toHaveLength(2)
    expect(new Set(digests()).size).toBe(7)
  })
})

describe('refused is', () => {
  it.each(needed)('a device without %s, before it signs anything', async (missing) => {
    const capabilities = needed.filter((capability) => capability !== missing)
    const { device, pair } = setup({ capabilities, approval: 'session' })
    await expect(pair()).rejects.toMatchObject({ kind: 'unsupported', message: cannotSignAll })
    expect(device.log).not.toContain('sign')
    expect(device.sessions).toBe(0)
  })

  it.each([
    ['transactions of version 2', (tx: Transaction) => tx.version === 2],
    ['transactions of version 3', (tx: Transaction) => tx.version === 3],
    ['inputs worth nothing', (tx: Transaction) => inputsOf(tx)[0].witnessUtxo!.amount === 0n],
    ['sighash ALL', (tx: Transaction) => inputsOf(tx)[0].sighashType === SigHash.ALL],
    ...['multisig', 'csv-multisig', 'cltv-multisig', 'condition-multisig'].map(
      (leaf) => [`the leaf ${leaf}`, (tx: Transaction) => leavesOf(tx).some((type) => type === leaf)] as const,
    ),
  ] as const)('a device that cannot sign %s', async (_, cannot) => {
    for (const signs of kinds.slice(1)) {
      const { device, pair } = setup({ signs })
      device.signTx = async (tx, key) => (cannot(tx) ? tx : key.sign(tx))
      await expect(pair()).rejects.toMatchObject({ kind: 'invalid-result' })
    }
  })

  it.each(['Schnorr', 'ECDSA'])('a card whose %s signature is wrong', async (algorithm) => {
    const { device, pair } = setup()
    const wrong = algorithm === 'Schnorr' ? 1 : 2
    device.alter = (signatures) => (device.jobs.length === wrong ? [new Uint8Array(64)] : signatures)
    await expect(pair()).rejects.toMatchObject({ kind: 'invalid-result' })
    expect(device.jobs).toHaveLength(wrong)
  })

  it('a device that says itself what is wrong, in its own words', async () => {
    const { device, pair } = setup({ signs: 'bundle' })
    device.signTx = () => Promise.reject(new SignerError('unsupported', 'Update your hardware wallet.'))
    await expect(pair()).rejects.toMatchObject({ kind: 'unsupported', message: 'Update your hardware wallet.' })
  })

  it('a card in a reader only once: the next card has to answer for itself', async () => {
    const { device, link, pair } = setup({ approval: 'session' })
    const key = secp256k1.getPublicKey(secretOf(2))
    await expect(pair(key)).rejects.toMatchObject({ kind: 'wrong-signer', message: otherKey })
    expect(link.getSnapshot().connected).toBe(false)
    device.card = fakeCard({ identity: 'second card', secret: secretOf(2) })
    await expect(pair(key)).resolves.toMatchObject({ publicKey: hex.encode(key) })
  })

  it('work that no action of the user covers', async () => {
    const { device, link } = setup()
    await expect(proveSigner(link)).rejects.toMatchObject({ kind: 'refused' })
    expect(device.log).toEqual([])
  })
})

describe('the expected key', () => {
  it.each(kinds)('lets no other key pass, and signs nothing with it (%s)', async (signs) => {
    const { device, pair } = setup({ signs, card: fakeCard({ secret: secretOf(1) }) })
    const key = secp256k1.getPublicKey(secretOf(1))
    const mirrored = Uint8Array.of(key[0] ^ 1, ...key.slice(1))
    for (const other of [secp256k1.getPublicKey(secretOf(2)), mirrored])
      await expect(pair(other)).rejects.toMatchObject({ kind: 'wrong-signer', message: otherKey })
    expect(device.log).not.toContain('sign')
    await expect(pair(key)).resolves.toMatchObject({ publicKey: hex.encode(key) })
  })

  /** Of made-up words. The path is the one that the Satochip driver uses. */
  async function wallet(fill: number) {
    const words = entropyToMnemonic(new Uint8Array(16).fill(fill), wordlist)
    const seed = mnemonicToSeedSync(words)
    const software = await MnemonicIdentity.fromMnemonic(words, { isMainnet: false }).compressedPublicKey()
    return { seed, software, onCard: HDKey.fromMasterSeed(seed).derive("m/86'/1'/0'/0/0").publicKey }
  }

  it('is the same in the software wallet and on a card with the same words', async () => {
    const wallets = await Promise.all(Array.from({ length: 8 }, (_, fill) => wallet(fill)))
    for (const { software, onCard } of wallets) expect(software).toEqual(onCard)
    expect(new Set(wallets.map(({ onCard }) => onCard![0]))).toEqual(new Set([2, 3]))
  })

  it('makes sure that the written words restore the new card', async () => {
    const [shown, other] = await Promise.all([wallet(1), wallet(2)])
    const create = { pin: '1234', recoveryCode: 'a made-up code..' }
    const empty = () => setup({ card: fakeCard({ secret: undefined, pin: undefined }) })
    const paired = empty().pair(shown.software, { ...create, seed: shown.seed })
    await expect(paired).resolves.toMatchObject({ publicKey: hex.encode(shown.software) })
    const mixedUp = empty().pair(shown.software, { ...create, seed: other.seed })
    await expect(mixedUp).rejects.toMatchObject({ kind: 'wrong-signer', message: otherKey })
  })
})
