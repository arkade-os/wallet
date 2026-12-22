// @vitest-environment node
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findDriver, signerDrivers } from '../../../lib/signers/drivers'
import { createSignerLink } from '../../../lib/signers/link'
import { SignerError, type OpenSigner, type SignerErrorKind, type SignerRecordV1 } from '../../../lib/signers/types'
import { digestJob, secretOf } from './fakes'

type Input = Record<string, any>

const driver = findDriver('satochip')!
const path = "m/86'/1'/0'/0/0"
const identity = 'ab'.repeat(32)
const publicKey = hex.encode(secp256k1.getPublicKey(secretOf(7)))
const card = { publicKey, identity, version: '0.16-0.1' }
const message = 'Pay\nHold the card.'

const signatureOf = (algorithm: string, digest: Uint8Array) =>
  algorithm === 'ecdsa' ? secp256k1.sign(digest, secretOf(7), { prehash: false }) : schnorr.sign(digest, secretOf(7))

const invoke = vi.fn<(command: string, input: Input) => Promise<unknown>>()
/** What the plugin answers to each command. Rust rejects with a bare string. */
let host: Record<string, (input: Input) => unknown>

beforeEach(() => {
  host = {
    available: () => ({ transport: 'nfc', enabled: true }),
    open: () => card,
    setup: () => ({ ...card, keptCode: false }),
    sign: ({ algorithm, digest }) => ({ signature: hex.encode(signatureOf(algorithm, hex.decode(digest))) }),
    close: () => null,
  }
  invoke.mockReset().mockImplementation(async (command, input) => host[command.replace('plugin:smartcard|', '')](input))
  vi.stubGlobal('window', {
    __ARKADE_NATIVE__: { version: 1, platform: 'ios' },
    __TAURI__: { core: { invoke } },
  })
})

afterEach(() => vi.unstubAllGlobals())

const sent = (command: string): Input[] =>
  invoke.mock.calls.filter(([name]) => name === `plugin:smartcard|${command}`).map(([, input]) => input)

const reject = (answer: unknown) => () => Promise.reject(answer)
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** The host keeps this command waiting until the test answers it. */
function hold(command: string): (reply: unknown) => void {
  let answer: ((reply: unknown) => void) | undefined
  host[command] = () => new Promise((resolve) => (answer = resolve))
  return (reply) => answer?.(reply)
}

function opening(options: Partial<OpenSigner> = {}): OpenSigner {
  const { signal } = new AbortController()
  return { transport: { id: 'nfc', approval: 'job', enabled: true }, network: 'mutinynet', message, signal, ...options }
}

const recordWith = (driverState?: string): SignerRecordV1 => ({
  version: 1,
  driver: 'satochip',
  publicKey,
  capabilities: ['tapscript', 'ownership-proof'],
  driverState,
})

const failure = (work: Promise<unknown>): Promise<SignerError> =>
  work.then(
    () => expect.unreachable(),
    (error) => error,
  )

describe('the Satochip entry', () => {
  it('is for test networks and signs one digest at a time', () => {
    expect(signerDrivers).toEqual([driver])
    expect(driver).toMatchObject({ label: 'Satochip', signs: 'digest', pin: { min: 4, max: 16, digits: false } })
    expect(driver.networks).toEqual(['testnet', 'signet', 'mutinynet', 'regtest'])
    expect(driver.create!.pin).toEqual({ min: 6, max: 16, digits: true })
    const codes = [driver.create!.newRecoveryCode(), driver.create!.newRecoveryCode()]
    codes.forEach((code) => expect(code).toMatch(/^[0-9a-f]{16}$/))
    expect(codes[0]).not.toBe(codes[1])
    expect(findDriver('other')).toBeUndefined()
  })
})

describe('transports', () => {
  it.each([
    [{ transport: 'nfc', enabled: true }, [{ id: 'nfc', approval: 'job', enabled: true }]],
    [{ transport: 'nfc', enabled: false }, [{ id: 'nfc', approval: 'job', enabled: false }]],
    [{ transport: 'smartcard', enabled: true }, [{ id: 'smartcard', approval: 'session', enabled: true }]],
    [{ transport: null, enabled: false }, []],
    [{ transport: 'usb', enabled: true }, []],
    [null, []],
  ])('%j', async (answer, transports) => {
    host.available = () => answer
    expect(await driver.transports()).toEqual(transports)
  })

  it('are none without the plugin, and none in a browser', async () => {
    host.available = reject('plugin smartcard not found')
    expect(await driver.transports()).toEqual([])
    vi.stubGlobal('window', {})
    expect(await driver.transports()).toEqual([])
    expect(invoke).toHaveBeenCalledOnce()
  })
})

describe('open', () => {
  it('finds the card at the default path while it is paired', async () => {
    const opened = await driver.open(opening({ pin: '1234', lastTry: true }))
    const [{ session, ...input }] = sent('open')
    expect(session).toMatch(/^[0-9a-f-]{36}$/)
    expect(input).toEqual({ card: 'satochip', path, pin: '1234', lastTry: true, message, timeoutMs: 60_000 })
    expect(hex.encode(opened.publicKey)).toBe(publicKey)
    expect(opened.capabilities).toEqual(['tapscript', 'ownership-proof', 'ecdsa'])
    expect(JSON.parse(opened.driverState!)).toEqual({ path, identity })
  })

  it('uses the path and the card of the wallet', async () => {
    const record = recordWith(JSON.stringify({ path: 'm/1', identity: 'cd'.repeat(32) }))
    const opened = await driver.open(opening({ record }))
    expect(sent('open')[0]).toMatchObject({ path: 'm/1', expectedIdentity: 'cd'.repeat(32) })
    expect(JSON.parse(opened.driverState!)).toEqual({ path: 'm/1', identity })
    await driver.open(opening({ record, acceptOther: true }))
    expect(sent('open')[1]).toMatchObject({ path: 'm/1', expectedIdentity: undefined })
  })

  it.each([undefined, '', 'null', '{"path":1,"identity":"xyz"}'])(
    'takes a damaged state as none: %s',
    async (state) => {
      await driver.open(opening({ record: recordWith(state) }))
      expect(sent('open')[0]).toMatchObject({ path, expectedIdentity: undefined })
    },
  )

  it('signs by Schnorr and by ECDSA until it is closed', async () => {
    const opened = await driver.open(opening())
    const { signal } = new AbortController()
    for (const needs of ['tapscript', 'ownership-proof', 'ecdsa'] as const) {
      const job = digestJob(2, needs)
      const signatures = await opened.sign(job, { signal, message: 'Signing' })
      const algorithm = needs === 'ecdsa' ? 'ecdsa' : 'schnorr'
      expect(signatures.map(({ length }) => length)).toEqual([64, 64])
      expect(sent('sign').slice(-2)).toEqual(
        job.slots.map(({ digest }) => ({
          session: sent('open')[0].session,
          algorithm,
          digest: hex.encode(digest),
          message: 'Signing',
        })),
      )
    }
    host.close = reject('FAILED: gone')
    await opened.close({ success: true })
    await opened.close({ success: false, message: 'Lost' })
    const { session } = sent('open')[0]
    expect(sent('close')).toEqual([
      { session, success: true },
      { session, success: false, message: 'Lost' },
    ])
  })
})

describe('create', () => {
  const words = { seed: new Uint8Array(64).fill(1), pin: '654321', recoveryCode: '0123456789abcdef' }

  it.each([true, false])('writes the words to the default path (code kept: %s)', async (keptCode) => {
    host.setup = () => ({ ...card, keptCode })
    const opened = await driver.create!.run({ ...opening({ lastTry: false }), ...words })
    const [{ session, ...input }] = sent('setup')
    const { pin, recoveryCode } = words
    const seed = '01'.repeat(64)
    expect(input).toEqual({
      card: 'satochip',
      path,
      pin,
      recoveryCode,
      seed,
      lastTry: false,
      message,
      timeoutMs: 60_000,
    })
    expect(opened.keptCode).toBe(keptCode)
    await opened.close()
    expect(sent('close')).toEqual([{ session }])
  })
})

describe('refusals of the host', () => {
  const recovery =
    'This card is blocked after too many wrong PINs. Unblock it with your PIN recovery code in the app of the card maker. This wallet cannot do that.'
  const cannotRead = 'This device cannot read cards now. Switch on NFC or connect a card reader, then try again.'
  const failed = 'Your hardware wallet could not finish. Try again.'

  it.each<[answer: string, kind: SignerErrorKind, message: string | RegExp, detail?: object]>([
    ['USER_CANCELLED', 'cancelled', 'You cancelled signing.'],
    ['ABSENT', 'absent', /was not found/],
    ['UNAVAILABLE', 'absent', cannotRead],
    ['DISABLED', 'absent', cannotRead],
    ['BUSY', 'busy', /is busy/],
    ['MULTIPLE', 'wrong-signer', 'There are two cards. Take one away and try again.'],
    ['OTHER_CARD', 'wrong-signer', /belongs to another wallet/, { canAccept: true }],
    ['LOCKED: 4', 'locked', /is locked/, { triesLeft: 4, wrongPin: false }],
    ['WRONG_PIN: 11', 'locked', /is locked/, { triesLeft: 11, wrongPin: true }],
    ['BLOCKED', 'locked', recovery, { triesLeft: 0 }],
    ['WRONG_PIN: 0', 'locked', recovery, { triesLeft: 0 }],
    ['EMPTY', 'unsupported', /^This card is empty/],
    ['NOT_EMPTY', 'unsupported', /already holds keys/],
    ['OLD_APPLET', 'unsupported', /too old/],
    ['TWO_FACTOR', 'unsupported', /2FA/],
    ['SCHNORR_OFF', 'unsupported', /^Schnorr or Nostr/],
    ['NFC_OFF', 'unsupported', /^NFC is switched off on this card/],
    ['BAD_RESPONSE: too short', 'invalid-result', /wrong signature/],
    ['FAILED: 6F00', 'failed', failed],
    ['LOCKED', 'failed', failed],
    ['WRONG_PIN: many', 'failed', failed],
    ['ABSENT card', 'failed', failed],
    ['constructor', 'failed', failed],
    ['', 'failed', failed],
  ])('%s', async (answer, kind, text, detail = {}) => {
    host.open = reject(answer)
    const error = await failure(driver.open(opening()))
    expect(error).toBeInstanceOf(SignerError)
    expect(error.kind).toBe(kind)
    expect(error.message).toMatch(text)
    const { cause, ...rest } = error.detail
    expect(rest).toEqual(detail)
    expect((cause as Error).message).toBe(answer)
    const { session } = sent('open')[0]
    expect(sent('close')).toEqual([{ session, success: false, message: error.message }])
  })

  it('come from setup and sign as well', async () => {
    const opened = await driver.open(opening())
    host.sign = reject('ABSENT')
    const { signal } = new AbortController()
    expect((await failure(opened.sign(digestJob(1), { signal, message }))).kind).toBe('absent')
    host.setup = reject('NOT_EMPTY')
    const words = { seed: new Uint8Array(64), pin: '654321', recoveryCode: '0123456789abcdef' }
    expect((await failure(driver.create!.run({ ...opening(), ...words }))).message).toMatch(/already holds keys/)
  })
})

describe('an answer that cannot be right', () => {
  it.each([
    null,
    {},
    { ...card, publicKey: publicKey.slice(2) },
    { ...card, publicKey: publicKey.toUpperCase() },
    { ...card, publicKey: 7 },
    { ...card, identity: undefined },
    { ...card, identity: `${identity}00` },
    { ...card, identity: 'xy'.repeat(32) },
  ])('to open: %j', async (answer) => {
    host.open = () => answer
    expect((await failure(driver.open(opening()))).kind).toBe('invalid-result')
    expect(sent('close')).toHaveLength(1)
  })

  it('to setup, which has to say whose recovery code counts', async () => {
    host.setup = () => card
    const words = { seed: new Uint8Array(64), pin: '654321', recoveryCode: '0123456789abcdef' }
    expect((await failure(driver.create!.run({ ...opening(), ...words }))).kind).toBe('invalid-result')
    expect(sent('close')).toHaveLength(1)
  })

  it.each([null, {}, { signature: '30'.repeat(70) }, { signature: 'zz'.repeat(64) }])('to sign: %j', async (answer) => {
    const opened = await driver.open(opening())
    host.sign = () => answer
    const { signal } = new AbortController()
    expect((await failure(opened.sign(digestJob(1), { signal, message }))).kind).toBe('invalid-result')
  })
})

describe('an abort', () => {
  const reason = new SignerError('cancelled')

  it('ends open at once, and closes the card that is opened too late', async () => {
    const answer = hold('open')
    // The close of the host may take its time too.
    hold('close')
    const controller = new AbortController()
    const opened = failure(driver.open(opening({ signal: controller.signal })))
    controller.abort(reason)
    expect(await opened).toBe(reason)
    const { session } = sent('open')[0]
    expect(sent('close')).toEqual([{ session }])
    answer(card)
    await settle()
    expect(sent('close')).toEqual([{ session }, { session }])
    host.open = () => card
    await driver.open(opening())
    expect(sent('open')[1].session).not.toBe(session)
    expect(sent('close')).toHaveLength(2)
  })

  it('is not surprised when the host ends the open later', async () => {
    const answer = hold('open')
    const controller = new AbortController()
    const opened = failure(driver.open(opening({ signal: controller.signal })))
    controller.abort(reason)
    expect(await opened).toBe(reason)
    answer(Promise.reject('USER_CANCELLED'))
    await settle()
    expect(sent('close')).toHaveLength(1)
  })

  it('ends sign at once, and a late signature goes nowhere', async () => {
    const opened = await driver.open(opening())
    const answer = hold('sign')
    const controller = new AbortController()
    const signed = failure(opened.sign(digestJob(2), { signal: controller.signal, message }))
    controller.abort(reason)
    expect(await signed).toBe(reason)
    const { session } = sent('open')[0]
    expect(sent('close')).toEqual([{ session }])
    answer({ signature: 'ab'.repeat(64) })
    await settle()
    expect(sent('sign')).toHaveLength(1)
  })

  it('before open sends nothing', async () => {
    expect(await failure(driver.open(opening({ signal: AbortSignal.abort(reason) })))).toBe(reason)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('after a command has ended does not close the session', async () => {
    const controller = new AbortController()
    const { signal } = controller
    const opened = await driver.open(opening({ signal }))
    await opened.sign(digestJob(1), { signal, message })
    controller.abort(reason)
    await settle()
    expect(sent('close')).toEqual([])
  })
})

describe('together with the link', () => {
  const title = 'Pay 21 sats'

  async function pay(link: ReturnType<typeof createSignerLink>, pins: string[], count = 2) {
    const payment = link.run(title, () => link.sign(digestJob(count), 'wallet')).catch((error) => error)
    for (const pin of pins) {
      await settle()
      const { prompt } = link.getSnapshot()
      if (prompt?.kind !== 'pin') expect.unreachable(prompt?.kind)
      else prompt.submit(pin)
    }
    return payment
  }

  it('pays with a card on an iPhone', async () => {
    const link = createSignerLink({ driver, network: 'mutinynet' })
    const save = vi.fn()
    link.adopt(recordWith(JSON.stringify({ path, identity })), save)
    host.open = ({ pin }) => (pin === '1234' ? card : reject('WRONG_PIN: 4')())
    expect(await pay(link, ['0000', '1234'])).toHaveLength(2)
    expect(sent('open').map(({ pin, message: text }) => [pin, text])).toEqual([
      ['0000', `${title}\nHold the card at the top of your iPhone.`],
      ['1234', `${title}\nLift the card, then hold it again.`],
    ])
    const { session } = sent('open')[1]
    expect(sent('sign').map(({ session: id, message: text }) => [id, text])).toEqual([
      [session, `${title}\nSigning 1 of 2. Keep the card in place.`],
      [session, `${title}\nSigning 2 of 2. Keep the card in place.`],
    ])
    expect(sent('close').at(-1)).toEqual({ session, success: true })
    expect(save).not.toHaveBeenCalled()
  })

  it('stays usable when the host never answers', async () => {
    const link = createSignerLink({ driver, network: 'mutinynet' })
    hold('sign')
    const payment = pay(link, ['1234'])
    await settle()
    await settle()
    expect(link.getSnapshot().prompt?.kind).toBe('signing')
    link.cancel()
    expect((await payment).kind).toBe('cancelled')
    expect(new Set(sent('close').map(({ session }) => session))).toEqual(new Set([sent('open')[0].session]))
    host.sign = ({ digest }) => ({ signature: hex.encode(signatureOf('schnorr', hex.decode(digest))) })
    expect(await pay(link, ['1234'], 1)).toHaveLength(1)
  })
})
