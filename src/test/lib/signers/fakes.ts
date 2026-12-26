import { DefaultVtxo, SingleKey, Transaction } from '@arkade-os/sdk'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { HDKey } from '@scure/bip32'
import { SigHash } from '@scure/btc-signer'
import { tapLeafHash } from '@scure/btc-signer/payment.js'
import { signaturesFromPsbts } from '../../../lib/signers/prepare'
import {
  SignerError,
  type OpenSigner,
  type PinRule,
  type SignatureSlot,
  type SignerCapability,
  type SignerDriver,
  type SignerRecordV1,
  type SignerSession,
  type SignerTransport,
  type SigningJob,
} from '../../../lib/signers/types'

export const secretOf = (fill: number) => new Uint8Array(32).fill(fill)
const everything: SignerCapability[] = ['tapscript', 'ownership-proof', 'ecdsa']

/** No `secret`: empty. No `pin`: never set up. `locked`: a device that asks for its PIN itself. */
export type FakeCard = {
  identity: string
  secret?: Uint8Array
  pin?: string
  tries: number
  locked?: boolean
  setUpHere?: boolean
}

export const fakeCard = (card: Partial<FakeCard> = {}): FakeCard => ({
  identity: 'first card',
  secret: secretOf(7),
  pin: '1234',
  tries: 5,
  ...card,
})

export const recordOf = ({ identity, secret }: FakeCard): SignerRecordV1 => ({
  version: 1,
  driver: 'fake',
  publicKey: hex.encode(secp256k1.getPublicKey(secret!)),
  capabilities: everything,
  driverState: JSON.stringify({ identity }),
})

type FakeOptions = {
  signs?: SignerDriver['signs']
  approval?: SignerTransport['approval']
  card?: FakeCard
  pin?: PinRule | false
  capabilities?: SignerCapability[]
}

/** Any of the three kinds of device. What this returns is the world around the driver, for the test to change. */
export function fakeDevice(options: FakeOptions = {}) {
  const { signs = 'digest', approval = 'job', card = fakeCard() } = options
  const { pin = signs === 'digest' && { min: 4, max: 16, digits: false } } = options
  const { capabilities = signs === 'digest' ? everything : everything.slice(0, 2) } = options
  const id = approval === 'job' ? 'nfc' : 'smartcard'

  const world = {
    /** What lies on the device now. */
    card: card as FakeCard | undefined,
    transports: [{ id, approval, enabled: true }] as SignerTransport[],
    /** How many calls of `sign` the next taps last. -1 is a card that slips while it is opened. */
    taps: [] as number[],
    /** An answer comes after this promise. One that never settles is a driver that hangs. */
    late: {} as { open?: Promise<unknown>; sign?: Promise<unknown>; close?: Promise<unknown> },
    /** For a device that gives a wrong answer. */
    alter: (signatures: Uint8Array[]) => signatures,
    /** For a device that gets PSBTs and changes them. */
    signTx: (tx: Transaction, key: SingleKey) => key.sign(tx),
    /** Sessions that are open now, and the most that ever were at the same time. */
    sessions: 0,
    mostSessions: 0,
    log: [] as string[],
    messages: [] as string[],
    jobs: [] as SigningJob[],
    driver: undefined as unknown as SignerDriver,
  }

  function checkPin(held: FakeCard, { pin: typed, lastTry }: OpenSigner): void {
    const { tries: triesLeft } = held
    if (held.locked) throw new SignerError('locked')
    if (pin === false) return
    if (!triesLeft) throw new SignerError('locked', 'The card is blocked.', { triesLeft })
    if (typed === undefined || (triesLeft === 1 && !lastTry)) throw new SignerError('locked', undefined, { triesLeft })
    if (typed !== held.pin) {
      held.tries -= 1
      const message = held.tries ? undefined : 'The card is blocked.'
      throw new SignerError('locked', message, { triesLeft: held.tries, wrongPin: true })
    }
    held.tries = 5
  }

  async function present(step: string, { message }: OpenSigner): Promise<{ held: FakeCard; lasts: number }> {
    world.log.push(step)
    world.messages.push(message)
    await world.late.open
    if (!world.card) throw new SignerError('absent')
    return { held: world.card, lasts: world.taps.shift() ?? Infinity }
  }

  function session(held: FakeCard, lasts: number, keptCode?: boolean): SignerSession {
    let left = lasts
    let open = true
    world.sessions += 1
    world.mostSessions = Math.max(world.mostSessions, world.sessions)
    return {
      publicKey: secp256k1.getPublicKey(held.secret!),
      capabilities,
      driverState: JSON.stringify({ identity: held.identity }),
      keptCode,
      async sign(job, { message }) {
        world.log.push('sign')
        world.messages.push(message)
        await world.late.sign
        if (!open || world.card !== held || !left) throw new SignerError('absent')
        left -= 1
        world.jobs.push(job)
        if (signs === 'digest') return world.alter([signDigest(job, held.secret!)])
        return world.alter(await signPsbts(job, held.secret!, world.signTx))
      },
      async close(result) {
        if (open) world.log.push(result?.success ? 'close' : 'close with error')
        if (open) world.sessions -= 1
        open = false
        await world.late.close
      },
    }
  }

  world.driver = {
    id: 'fake',
    label: 'Fake',
    networks: ['regtest'],
    signs,
    pin,
    transports: async () => structuredClone(world.transports),
    async open(opening) {
      const { held, lasts } = await present('open', opening)
      const expected = opening.record && JSON.parse(opening.record.driverState!).identity
      if (expected && expected !== held.identity && !opening.acceptOther)
        throw new SignerError('wrong-signer', undefined, { canAccept: true })
      checkPin(held, opening)
      if (lasts < 0) throw new SignerError('absent')
      return session(held, lasts)
    },
    create: {
      pin: { min: 6, max: 16, digits: true },
      newRecoveryCode: () => 'a made-up code..',
      async run(opening) {
        const { held, lasts } = await present('create', opening)
        const secret = HDKey.fromMasterSeed(opening.seed).derive("m/86'/1'/0'/0/0").privateKey!
        if (held.secret && hex.encode(held.secret) !== hex.encode(secret)) throw new SignerError('unsupported')
        if (held.pin === undefined) Object.assign(held, { pin: opening.pin, setUpHere: true })
        checkPin(held, opening)
        if (lasts < 0) throw new SignerError('absent')
        held.secret = secret
        return session(held, lasts, !held.setUpHere)
      },
    },
  }
  return world
}

function signDigest({ slots }: SigningJob, secret: Uint8Array): Uint8Array {
  if (slots.length !== 1) throw new Error('This device gets one digest at a time')
  const [{ needs, digest }] = slots
  return needs === 'ecdsa' ? secp256k1.sign(digest, secret, { prehash: false }) : schnorr.sign(digest, secret)
}

/** The device believes no digest of a transaction. It signs the PSBTs, and the driver takes the signatures out. */
async function signPsbts(
  { slots, psbts = [] }: SigningJob,
  secret: Uint8Array,
  signTx: (tx: Transaction, key: SingleKey) => Promise<Transaction>,
): Promise<Uint8Array[]> {
  const key = SingleKey.fromPrivateKey(secret)
  const signed = await Promise.all(psbts.map((psbt) => signTx(Transaction.fromPSBT(psbt), key)))
  const answers = signed.map((tx) => tx.toPSBT())
  const spends = slots.filter(({ source }) => source)
  const signatures = signaturesFromPsbts({ slots: spends, psbts }, answers, secp256k1.getPublicKey(secret))
  return slots.map((slot) => (slot.source ? signatures.shift()! : signDigest({ slots: [slot] }, secret)))
}

export const digestJob = (count: number, needs: SignerCapability = 'tapscript'): SigningJob => ({
  slots: Array.from({ length: count }, (_, index) => ({ needs, digest: secretOf(index + 1) })),
})

/** Transactions with so many inputs each, and one slot for every input. */
export function psbtJob(...inputs: number[]): SigningJob {
  const pubKey = schnorr.getPublicKey(secretOf(7))
  const serverPubKey = schnorr.getPublicKey(secretOf(8))
  const script = new DefaultVtxo.Script({ pubKey, serverPubKey, csvTimelock: { type: 'blocks', value: 144n } })
  const leaf = script.forfeit()
  const body = leaf[1].subarray(0, -1)
  const slots: SignatureSlot[] = []
  const psbts = inputs.map((count, psbt) => {
    const tx = new Transaction({ version: 3 })
    const witnessUtxo = { script: script.pkScript, amount: 1_000n }
    for (let index = 0; index < count; index++)
      tx.addInput({ txid: secretOf(psbt + 1), index, witnessUtxo, tapLeafScript: [leaf] })
    tx.addOutput(witnessUtxo)
    const scripts = Array<Uint8Array>(count).fill(script.pkScript)
    const amounts = Array<bigint>(count).fill(1_000n)
    for (let input = 0; input < count; input++) {
      const digest = tx.preimageWitnessV1(input, scripts, SigHash.DEFAULT, amounts, undefined, body, 0xc0)
      slots.push({ needs: 'tapscript', digest, source: { psbt, input, leafHash: tapLeafHash(body, 0xc0) } })
    }
    return tx.toPSBT()
  })
  return { slots, psbts }
}
