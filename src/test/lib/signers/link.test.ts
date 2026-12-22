// @vitest-environment node
import { inspect } from 'node:util'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignerLink } from '../../../lib/signers/link'
import type { NewSigner, SignerLink, SignerPrompt, SignerRunOptions, SigningJob } from '../../../lib/signers/types'
import { digestJob, fakeCard, fakeDevice, psbtJob, recordOf, secretOf } from './fakes'

const title = 'Pay 21 sats'
const never = new Promise<never>(() => undefined)
const nothing = async () => undefined

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('window', { __ARKADE_NATIVE__: { version: 1, platform: 'android' } })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function setup(options?: Parameters<typeof fakeDevice>[0]) {
  const device = fakeDevice(options)
  const link = createSignerLink({ driver: device.driver, network: 'regtest' })
  const save = vi.fn()
  link.adopt(recordOf(device.card!), save)
  return { device, link, save }
}

/** Runs everything that waits only for promises. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

const outcome = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'done',
    (error) => error.kind,
  )

const pay = (link: SignerLink, job = digestJob(1), options?: SignerRunOptions) =>
  link.run(title, () => link.sign(job, 'wallet'), options)

/** The prompt that is shown now. It has to be of this kind. */
async function shown<K extends SignerPrompt['kind']>(link: SignerLink, kind: K) {
  await settle()
  const { prompt } = link.getSnapshot()
  expect(prompt?.kind).toBe(kind)
  return prompt as Extract<SignerPrompt, { kind: K }>
}

async function typePin(link: SignerLink, pin = '1234') {
  const prompt = await shown(link, 'pin')
  prompt.submit(pin)
  await settle()
  return prompt
}

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => (resolve = done))
  return { promise, resolve }
}

function expectSigned({ slots }: SigningJob, signatures: readonly Uint8Array[]) {
  const key = secp256k1.getPublicKey(secretOf(7))
  const valid = slots.map(({ needs, digest }, index) =>
    needs === 'ecdsa'
      ? secp256k1.verify(signatures[index], digest, key, { prehash: false })
      : schnorr.verify(signatures[index], digest, key.slice(1)),
  )
  expect(valid).toEqual(slots.map(() => true))
}

const digestsOf = (jobs: SigningJob[]) => jobs.flatMap(({ slots }) => slots.map(({ digest }) => hex.encode(digest)))
const count = (log: string[], step: string) => log.filter((entry) => entry === step).length

async function connectedReader() {
  const reader = setup({ approval: 'session' })
  const payment = pay(reader.link)
  await typePin(reader.link)
  await payment
  reader.device.log.length = 0
  return reader
}

describe('who may use the device', () => {
  it('refuses work that no action asked for, opens nothing and remembers that it waits', async () => {
    const { device, link } = setup()
    expect(await outcome(link.sign(digestJob(1), 'wallet'))).toBe('refused')
    expect(await outcome(link.sign(digestJob(1), 'swaps'))).toBe('refused')
    expect(await outcome(link.connect())).toBe('refused')
    expect(link.getSnapshot()).toMatchObject({ connected: false, waiting: true })
    expect(link.getSnapshot().prompt).toBeUndefined()
    expect(device.log).toEqual([])
  })

  it('does not sign for a swap while the user pays for something else', async () => {
    const { device, link } = setup()
    const action = link.run(title, async () => {
      await link.sign(digestJob(1), 'wallet')
      return outcome(link.sign(digestJob(1), 'swaps'))
    })
    await typePin(link)
    expect(await action).toBe('refused')
    expect(count(device.log, 'sign')).toBe(1)
    expect(link.getSnapshot().waiting).toBe(true)
  })

  it('signs for a swap in an action that covers swaps', async () => {
    const { link } = setup()
    await outcome(link.sign(digestJob(1), 'swaps'))
    const job = digestJob(2)
    const action = link.run('Finish swaps', () => link.sign(job, 'swaps'), { swaps: true })
    expect(link.getSnapshot().waiting).toBe(false)
    await typePin(link)
    expectSigned(job, await action)
  })

  it('runs one action at a time, until that one has settled', async () => {
    const { link } = setup()
    const { promise, resolve } = deferred()
    const first = link.run(title, () => promise)
    await typePin(link)
    expect(await outcome(link.run(title, nothing))).toBe('busy')
    link.cancel()
    expect(await outcome(link.run(title, nothing))).toBe('busy')
    resolve()
    await first
    const second = link.run(title, nothing)
    await typePin(link)
    await second
  })

  it('stops a request that the action did not wait for', async () => {
    const { device, link } = setup()
    device.late.sign = never
    let left: Promise<unknown> | undefined
    const action = link.run(title, async () => {
      left = outcome(link.sign(digestJob(1), 'wallet'))
      await settle()
    })
    await typePin(link)
    await action
    expect(await left).toBe('cancelled')
    expect(link.getSnapshot().connected).toBe(false)
  })

  it('refuses a network that the driver does not know', async () => {
    const { driver, log } = fakeDevice()
    const link = createSignerLink({ driver, network: 'bitcoin' })
    await expect(pay(link)).rejects.toMatchObject({
      kind: 'unsupported',
      message: 'Your hardware wallet does not work on this network yet.',
    })
    expect(log).toEqual([])
  })
})

describe('a card on a phone', () => {
  it('asks for the PIN before the tap, once for all taps of an action', async () => {
    const { device, link } = setup()
    device.taps = [2]
    const job = digestJob(3)
    const payment = pay(link, job)
    await shown(link, 'pin')
    expect(device.log).toEqual([])
    await typePin(link)
    expectSigned(job, await payment)
    expect(count(device.log, 'open')).toBe(2)
    const next = outcome(pay(link))
    await shown(link, 'pin')
    link.cancel()
    expect(await next).toBe('cancelled')
  })

  it('shows no prompt while the action does something else', async () => {
    const { link } = setup()
    const { promise, resolve } = deferred()
    const action = link.run(title, () => promise)
    await typePin(link)
    expect(link.getSnapshot().prompt).toBeUndefined()
    resolve()
    await action
  })

  it('stays connected for two seconds after a signature', async () => {
    const { device, link } = setup()
    const { promise, resolve } = deferred()
    const action = link.run(title, async () => {
      await link.sign(digestJob(1), 'wallet')
      await promise
      await link.sign(digestJob(1), 'wallet')
    })
    await typePin(link)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(link.getSnapshot().connected).toBe(true)
    expect(link.getSnapshot().prompt).toMatchObject({ kind: 'signing', done: 1, total: 1 })
    await vi.advanceTimersByTimeAsync(1)
    expect(link.getSnapshot()).toMatchObject({ connected: false, prompt: undefined })
    expect(device.log).toEqual(['open', 'sign', 'close'])
    resolve()
    await action
    expect(device.log).toEqual(['open', 'sign', 'close', 'open', 'sign', 'close'])
    expect(device.messages[2]).toBe(`${title}\nLift the card, then hold it again.`)
  })

  it('is not closed by the timer while it signs, or while the next action asks for the PIN', async () => {
    const { device, link } = setup()
    const { promise, resolve } = deferred()
    const payment = link.run(title, async () => {
      await link.sign(digestJob(1), 'wallet')
      device.late.sign = promise
      return link.sign(digestJob(1), 'wallet')
    })
    await typePin(link)
    await vi.advanceTimersByTimeAsync(3_000)
    resolve()
    expect(await payment).toHaveLength(1)
    expect(count(device.log, 'open')).toBe(1)
    const next = pay(link)
    await shown(link, 'pin')
    await vi.advanceTimersByTimeAsync(3_000)
    await typePin(link)
    await next
  })

  it('uses one tap for requests that come together', async () => {
    const { device, link } = setup()
    const jobs = [digestJob(1), digestJob(2, 'ownership-proof'), digestJob(1, 'ecdsa')]
    const action = link.run(title, () => Promise.all(jobs.map((job) => link.sign(job, 'wallet'))))
    await typePin(link)
    const signed = await action
    jobs.forEach((job, index) => expectSigned(job, signed[index]))
    expect(device.log).toEqual(['open', 'sign', 'sign', 'sign', 'sign', 'close'])
  })

  it('does not touch the card for a job without slots', async () => {
    const { device, link } = setup()
    expect(await link.sign({ slots: [] }, 'wallet')).toEqual([])
    expect(device.log).toEqual([])
  })
})

describe('a card in a reader', () => {
  it('opens first, stays connected, and then signs waiting work without a question', async () => {
    const { device, link } = setup({ approval: 'session' })
    const payment = pay(link)
    expect(await shown(link, 'pin')).toMatchObject({ triesLeft: 5, wrong: false, title })
    expect(device.log).toEqual(['open'])
    await typePin(link)
    await payment
    await vi.advanceTimersByTimeAsync(60_000)
    const job = digestJob(2)
    expectSigned(job, await link.sign(job, 'swaps'))
    await pay(link)
    expect(device.log).toEqual(['open', 'open', 'sign', 'sign', 'sign', 'sign'])
    expect(link.getSnapshot()).toMatchObject({ connected: true, waiting: false, prompt: undefined })
  })

  it('refuses all waiting work at once when the card is gone', async () => {
    const { device, link } = await connectedReader()
    device.card = undefined
    const work = [link.sign(digestJob(2), 'swaps'), link.sign(digestJob(2), 'swaps')].map(outcome)
    expect(await Promise.all(work)).toEqual(['refused', 'refused'])
    expect(device.log).toEqual(['sign', 'close with error'])
    expect(link.getSnapshot()).toMatchObject({ connected: false, waiting: true, prompt: undefined })
  })

  it('asks for the card and the PIN when an action finds the session dead', async () => {
    const { device, link } = await connectedReader()
    // Taken out and put back.
    device.card = { ...device.card! }
    const payment = pay(link)
    await typePin(link)
    expect(await payment).toHaveLength(1)
    expect(device.log).toEqual(['sign', 'close with error', 'open', 'open', 'sign'])
  })

  it('is not blocked by work that hangs without an action', async () => {
    const { device, link } = await connectedReader()
    device.late.sign = never
    const hanging = outcome(link.sign(digestJob(1), 'swaps'))
    const payment = outcome(pay(link))
    await settle()
    link.cancel()
    expect([await hanging, await payment]).toEqual(['refused', 'cancelled'])
    device.late = {}
    const next = pay(link)
    await typePin(link)
    await next
  })

  it('closes the session of another key when a record is adopted', async () => {
    const { device, link } = await connectedReader()
    link.adopt(recordOf(fakeCard()))
    expect(link.getSnapshot().connected).toBe(true)
    link.adopt(recordOf(fakeCard({ secret: secretOf(9) })))
    expect(link.getSnapshot().connected).toBe(false)
    expect(count(device.log, 'close')).toBe(1)
  })
})

describe('the PIN', () => {
  it('is asked again after each wrong one, with a warning before the last try', async () => {
    const { device, link } = setup({ card: fakeCard({ tries: 3 }) })
    const payment = pay(link)
    expect(await typePin(link, '0000')).toMatchObject({ wrong: false, triesLeft: undefined })
    expect(await typePin(link, '0000')).toMatchObject({ wrong: true, triesLeft: 2 })
    expect(await typePin(link)).toMatchObject({ wrong: true, triesLeft: 1 })
    await payment
    expect(device.card!.tries).toBe(5)
  })

  it('is not sent for the last try before the user was warned', async () => {
    const { device, link } = setup({ card: fakeCard({ tries: 1 }) })
    const payment = pay(link).catch((error) => error)
    await typePin(link, '0000')
    expect(device.card!.tries).toBe(1)
    expect(await typePin(link, '0000')).toMatchObject({ wrong: false, triesLeft: 1 })
    expect(await payment).toMatchObject({ kind: 'locked', detail: { triesLeft: 0 }, message: 'The card is blocked.' })
    expect(link.getSnapshot().prompt).toBeUndefined()
  })

  it('is not for a device that asks for its own', async () => {
    const { device, link } = setup({ signs: 'bundle', card: fakeCard({ locked: true }) })
    const payment = pay(link, psbtJob(1))
    const prompt = await shown(link, 'unlock')
    device.card!.locked = false
    prompt.retry()
    expect(await payment).toHaveLength(1)
  })

  it('never gets into a snapshot, an error or a text for the device', async () => {
    const { device, link } = setup({ card: fakeCard({ pin: 'secret-pin', tries: 2 }) })
    const seen: unknown[] = []
    link.subscribe(() => seen.push(link.getSnapshot()))
    const payment = pay(link).catch((error) => seen.push(error))
    await typePin(link, 'secret-typo')
    await typePin(link, 'secret-typo')
    await payment
    device.card!.tries = 5
    device.alter = () => []
    const next = pay(link).catch((error) => seen.push(error))
    await typePin(link, 'secret-pin')
    await next
    expect(seen.length).toBeGreaterThan(5)
    expect(inspect([seen, device.messages], { depth: 10 })).not.toContain('secret-')
  })
})

describe('another card', () => {
  const backup = fakeCard({ identity: 'backup card' })

  it('signs after the user agreed, and is known from then on', async () => {
    const { device, link, save } = setup()
    device.card = backup
    const payment = pay(link)
    await typePin(link)
    ;(await shown(link, 'other-signer')).accept()
    await payment
    expect(save).toHaveBeenCalledExactlyOnceWith(recordOf(backup))
    const next = pay(link)
    await typePin(link)
    await next
    expect(save).toHaveBeenCalledOnce()
  })

  it('was one answer for one card: a third one is a new question', async () => {
    const { device, link, save } = setup()
    device.card = backup
    device.taps = [1]
    const payment = pay(link, digestJob(2))
    await typePin(link)
    const { accept } = await shown(link, 'other-signer')
    device.late.sign = settle().then(() => {
      device.card = fakeCard({ identity: 'third card' })
    })
    accept()
    await settle()
    ;(await shown(link, 'other-signer')).accept()
    await payment
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('gets nothing when the user says no', async () => {
    const { device, link, save } = setup()
    device.card = backup
    const payment = outcome(pay(link))
    await typePin(link)
    await shown(link, 'other-signer')
    link.cancel()
    expect(await payment).toBe('cancelled')
    expect(device.log).toEqual(['open'])
    expect(save).not.toHaveBeenCalled()
  })

  it('is refused for good when it has another key', async () => {
    const { device, link, save } = setup()
    device.card = fakeCard({ identity: 'other card', secret: secretOf(9) })
    const payment = outcome(pay(link))
    await typePin(link)
    ;(await shown(link, 'other-signer')).accept()
    expect(await payment).toBe('wrong-signer')
    expect(device.log).toEqual(['open', 'open', 'close with error'])
    expect(save).not.toHaveBeenCalled()
  })

  it('does not get the last try that the user confirmed for the first card', async () => {
    const { device, link } = setup({ card: fakeCard({ tries: 1 }) })
    const payment = pay(link)
    await typePin(link)
    device.card = { ...backup, pin: '9999', tries: 1 }
    await typePin(link)
    ;(await shown(link, 'other-signer')).accept()
    expect(await shown(link, 'pin')).toMatchObject({ triesLeft: 1, wrong: false })
    expect(device.card.tries).toBe(1)
    await typePin(link, '9999')
    await payment
  })

  it('is refused when its key is not the one of the record', async () => {
    const { device, link } = setup()
    link.adopt(recordOf(fakeCard({ secret: secretOf(9) })))
    const payment = outcome(pay(link))
    await typePin(link)
    expect(await payment).toBe('wrong-signer')
    expect(device.log).toEqual(['open', 'close with error'])
  })

  it.each(['job', 'session'] as const)('cannot take over while a card is paired (%s)', async (approval) => {
    const device = fakeDevice({ approval })
    const link = createSignerLink({ driver: device.driver, network: 'regtest' })
    if (approval === 'session') {
      const earlier = link.run(title, () => link.connect())
      await typePin(link)
      await earlier
    }
    const pairing = link.run(title, async () => {
      await link.connect()
      device.card = fakeCard({ identity: 'other card', secret: secretOf(9) })
      return outcome(link.sign(digestJob(1), 'wallet'))
    })
    await typePin(link)
    expect(await pairing).toBe('wrong-signer')
    expect(device.jobs).toEqual([])
  })
})

describe('a lost card', () => {
  it('is asked for again, and every slot is signed once', async () => {
    const { device, link } = setup()
    device.taps = [3, -1, 2, 0]
    const job = digestJob(8)
    const payment = pay(link, job)
    await typePin(link)
    expectSigned(job, await payment)
    expect(digestsOf(device.jobs)).toEqual(digestsOf([job]))
    expect(count(device.log, 'open')).toBe(5)
  })

  it.each([
    { taps: [-1, 0], opened: 2 },
    { taps: [0, -1], opened: 2 },
    { taps: [1, 0, 0], opened: 3 },
  ])('ends the action after two taps without a signature: $taps', async ({ taps, opened }) => {
    const { device, link } = setup()
    device.taps = taps
    const payment = outcome(pay(link, digestJob(3)))
    await typePin(link)
    expect(await payment).toBe('absent')
    expect(count(device.log, 'open')).toBe(opened)
    expect(link.getSnapshot()).toMatchObject({ connected: false, prompt: undefined })
  })
})

describe('devices that sign transactions', () => {
  it('gives a device with a screen one transaction at a time', async () => {
    const { device, link } = setup({ signs: 'transaction' })
    device.taps = [1]
    const job = psbtJob(2, 1)
    // The slots of one transaction do not have to stand side by side.
    const [first, second, other] = job.slots
    const mixed = { ...job, slots: [first, other, second] }
    expectSigned(mixed, await pay(link, mixed))
    expect(device.jobs.map(({ slots }) => slots.length)).toEqual([2, 1])
    expect(device.jobs.map(({ psbts }) => psbts)).toEqual([[job.psbts![0]], [job.psbts![1]]])
  })

  it('gives a device with an own app the whole job', async () => {
    const { device, link } = setup({ signs: 'bundle' })
    const job = psbtJob(2, 1)
    expectSigned(job, await pay(link, job))
    expect(device.jobs).toEqual([job])
  })
})

describe('a wrong answer', () => {
  const other = secretOf(9)
  it.each([
    ['of another key', ([signature]: Uint8Array[]) => [schnorr.sign(secretOf(1), other), signature].slice(0, 1)],
    ['for another digest', () => [schnorr.sign(secretOf(5), secretOf(7))]],
    ['with a sighash byte', ([signature]: Uint8Array[]) => [Uint8Array.of(...signature, 1)]],
    ['with too many signatures', ([signature]: Uint8Array[]) => [signature, signature]],
    ['with no signature', () => []],
  ])('%s gives the caller nothing and closes the session', async (_name, alter) => {
    const { device, link } = await connectedReader()
    const action = link.run(title, async () => {
      await link.sign(digestJob(1), 'wallet')
      device.alter = alter
      return outcome(link.sign(digestJob(1), 'wallet'))
    })
    expect(await action).toBe('invalid-result')
    expect(device.log).toEqual(['sign', 'sign', 'close with error'])
    expect(link.getSnapshot()).toMatchObject({ connected: false, prompt: undefined })
  })

  it('may be an ECDSA signature that others can change', async () => {
    const { device, link } = await connectedReader()
    device.alter = ([signature]) => {
      const { r, s } = secp256k1.Signature.fromBytes(signature)
      return [new secp256k1.Signature(r, secp256k1.Point.Fn.neg(s)).toBytes()]
    }
    expect(await outcome(pay(link, digestJob(1, 'ecdsa')))).toBe('invalid-result')
  })

  it('cannot come from a driver that changes the digest', async () => {
    const { device, link } = await connectedReader()
    device.alter = () => {
      device.jobs.at(-1)!.slots[0].digest.fill(5)
      return [schnorr.sign(secretOf(5), secretOf(7))]
    }
    const job = digestJob(1)
    expect(await outcome(pay(link, job))).toBe('invalid-result')
    expect(job).toEqual(digestJob(1))
  })
})

describe('cancel and close', () => {
  it.each(['open', 'sign'] as const)('free the caller although the driver never answers to %s', async (step) => {
    const { device, link } = setup()
    device.late[step] = never
    const action = link.run(title, async () => {
      const both = [link.sign(digestJob(1), 'wallet'), link.sign(digestJob(1), 'wallet')].map(outcome)
      return [...(await Promise.all(both)), await outcome(link.sign(digestJob(1), 'wallet'))]
    })
    await typePin(link)
    const { length } = device.log
    link.cancel()
    expect(await action).toEqual(['cancelled', 'cancelled', 'cancelled'])
    expect(device.log.slice(length)).toEqual(step === 'sign' ? ['close with error'] : [])
    expect(link.getSnapshot()).toMatchObject({ connected: false, prompt: undefined })
  })

  it('close a session that was opened too late', async () => {
    const { device, link } = setup()
    const { promise, resolve } = deferred()
    device.late.open = promise
    const payment = outcome(pay(link))
    await typePin(link)
    link.cancel()
    expect(await payment).toBe('cancelled')
    const next = pay(link)
    await typePin(link)
    expect(device.log).toEqual(['open'])
    resolve()
    await next
    expect(device.log).toEqual(['open', 'close with error', 'open', 'sign', 'close'])
  })

  it('do not hide a payment that was signed before', async () => {
    const { link } = setup()
    const { promise, resolve } = deferred()
    const payment = link.run(title, async () => {
      await link.sign(digestJob(1), 'wallet')
      await promise
      return 'sent'
    })
    await typePin(link)
    expect(link.getSnapshot().prompt).toMatchObject({ kind: 'signing', done: 1, total: 1 })
    link.cancel()
    expect(link.getSnapshot()).toMatchObject({ connected: false, prompt: undefined })
    resolve()
    expect(await payment).toBe('sent')
  })

  it('end the question for the PIN, and the action never starts', async () => {
    const { device, link } = setup()
    const action = vi.fn(nothing)
    const run = outcome(link.run(title, action))
    const prompt = await shown(link, 'pin')
    const closed = link.close()
    prompt.submit('1234')
    await closed
    expect(await run).toBe('cancelled')
    expect(action).not.toHaveBeenCalled()
    expect(link.getSnapshot().prompt).toBeUndefined()
    expect(device.log).toEqual([])
  })

  it('close a reader, and the next action opens it again', async () => {
    const { device, link } = await connectedReader()
    await link.close()
    expect(device.log).toEqual(['close'])
    expect(await outcome(link.sign(digestJob(1), 'swaps'))).toBe('refused')
    const next = pay(link)
    await typePin(link)
    await next
  })

  it.each([
    ['job', 'cancel'],
    ['session', 'cancel'],
    ['job', 'close'],
    ['session', 'close'],
  ] as const)('leave nothing behind, whenever they come (%s, %s)', async (approval, end) => {
    const outcomes: unknown[] = []
    for (let moment = 0; moment < 90; moment++) {
      const { device, link } = setup({ approval })
      device.taps = [1]
      const action = vi.fn(() => link.sign(digestJob(2), 'wallet'))
      const payment = outcome(link.run(title, action))
      const { submit } = await shown(link, 'pin')
      submit('1234')
      for (let step = 0; step < moment; step++) await Promise.resolve()

      const [started, { length }] = [action.mock.calls.length, device.log]
      const ended = link[end]()
      const later: unknown[] = []
      const unsubscribe = link.subscribe(() => later.push(link.getSnapshot().prompt))
      await ended
      if (end === 'close') expect(device.sessions).toBe(0)
      outcomes.push(await payment)
      await settle()
      unsubscribe()
      expect(later.filter(Boolean)).toEqual([])
      expect(action).toHaveBeenCalledTimes(started)
      expect(device.log.slice(length).filter((step) => !step.startsWith('close'))).toEqual([])

      const { connected, prompt } = link.getSnapshot()
      expect({ prompt, sessions: device.sessions }).toEqual({ prompt: undefined, sessions: connected ? 1 : 0 })
      if (approval === 'job') expect(connected).toBe(false)
      const next = pay(link)
      if (!connected) await typePin(link)
      expect(await next).toHaveLength(1)
      expect(device.mostSessions).toBe(1)
    }
    // The moments cover the whole payment.
    expect([outcomes[0], outcomes.at(-1)]).toEqual(['cancelled', 'done'])
    expect(new Set(outcomes).size).toBe(2)
  })

  it('cancel leaves an idle reader connected', async () => {
    const { device, link } = await connectedReader()
    link.cancel()
    expect(link.getSnapshot().connected).toBe(true)
    expect(device.log).toEqual([])
  })

  it('open again only after the old session has closed, but wait five seconds at most', async () => {
    const { device, link } = setup()
    const { promise, resolve } = deferred()
    device.late.close = promise
    for (const wait of [resolve, () => vi.advanceTimersByTimeAsync(5_000)]) {
      const first = pay(link)
      await typePin(link)
      await first
      device.log.length = 0
      const second = pay(link)
      await typePin(link)
      expect(device.log).toEqual([])
      await wait()
      await second
      expect(device.log).toEqual(['open', 'sign', 'close'])
      device.late.close = never
    }
  })
})

describe('a new card', () => {
  const create: NewSigner = { seed: secretOf(3), pin: '654321', recoveryCode: 'a made-up code..' }
  const empty = (card = {}) => fakeCard({ secret: undefined, pin: undefined, ...card })
  const setUp = (device: ReturnType<typeof fakeDevice>, link: SignerLink) => {
    const action = async () => {
      const samples = digestJob(2)
      const signatures = await link.sign(samples, 'wallet')
      const { publicKey, keptCode } = await link.connect()
      const valid = signatures.map((signature, i) =>
        schnorr.verify(signature, samples.slots[i].digest, publicKey.slice(1)),
      )
      return {
        valid,
        keptCode,
        key: hex.encode(publicKey),
        card: hex.encode(secp256k1.getPublicKey(device.card!.secret!)),
      }
    }
    return link.run('Set up your card', action, { create })
  }

  it.each(['job', 'session'] as const)('is written and used without another question (%s)', async (approval) => {
    const device = fakeDevice({ approval, card: empty() })
    const link = createSignerLink({ driver: device.driver, network: 'regtest' })
    const { valid, keptCode, key, card } = await setUp(device, link)
    expect(valid).toEqual([true, true])
    expect(key).toBe(card)
    expect(keptCode).toBe(false)
    expect(count(device.log, 'create')).toBe(1)
  })

  it('goes on where a lost card stopped it, and opens it normally once it is written', async () => {
    const device = fakeDevice({ card: empty() })
    const link = createSignerLink({ driver: device.driver, network: 'regtest' })
    device.taps = [-1, 1]
    expect((await setUp(device, link)).valid).toEqual([true, true])
    expect(device.log.filter((step) => step === 'create' || step === 'open')).toEqual(['create', 'create', 'open'])
  })

  it('asks for the PIN that the card had before, and says that its old code counts', async () => {
    const device = fakeDevice({ card: empty({ pin: '9999' }) })
    const link = createSignerLink({ driver: device.driver, network: 'regtest' })
    device.taps = [Infinity, 1]
    const result = setUp(device, link)
    expect(await typePin(link, '9999')).toMatchObject({ wrong: true, triesLeft: 4 })
    expect(await result).toMatchObject({ valid: [true, true], keptCode: true })
    expect(count(device.log, 'open')).toBe(1)
  })

  it('does not use the session of a card that is still connected', async () => {
    const { device, link } = await connectedReader()
    device.card = empty({ identity: 'new card' })
    link.adopt(recordOf(fakeCard({ secret: secretOf(7) })))
    expect(await outcome(setUp(device, link))).toBe('wrong-signer')
    expect(device.log.slice(0, 2)).toEqual(['close', 'create'])
  })
})

describe('errors', () => {
  it('rejects a request that the device cannot sign, and nothing else', async () => {
    const { device, link } = setup()
    link.adopt({ ...recordOf(fakeCard()), capabilities: ['tapscript'] })
    const action = link.run(title, async () => {
      const refused = await outcome(link.sign(digestJob(1, 'ecdsa'), 'wallet'))
      expect(device.log).toEqual([])
      return [refused, await outcome(link.sign(digestJob(1), 'wallet'))]
    })
    await typePin(link)
    expect(await action).toEqual(['unsupported', 'done'])
  })

  it('ends an action with the first error of the device, whatever it asks for later', async () => {
    const { device, link } = setup()
    const reason = new Error('cable')
    device.alter = () => {
      throw reason
    }
    const action = link.run(title, async () => {
      const both = [1, 1].map((slots) => link.sign(digestJob(slots), 'wallet').catch((error) => error))
      return [...(await Promise.all(both)), await link.sign(digestJob(1), 'wallet').catch((error) => error)]
    })
    await typePin(link)
    const [first, ...later] = await action
    expect(first).toMatchObject({ kind: 'failed', message: 'Your hardware wallet could not finish. Try again.' })
    expect(first.cause).toBe(reason)
    expect(later).toEqual([first, first])
    expect(device.log).toEqual(['open', 'sign', 'close with error'])
  })

  it.each([
    [[], 'This device cannot read cards now. Switch on NFC or connect a card reader, then try again.'],
    [['nfc'], 'NFC is switched off. Switch it on in the settings of your phone and try again.'],
    [['smartcard'], 'No card reader is ready. Connect your card reader and try again. On Linux, install pcscd first.'],
  ] as const)('says what to switch on: %j', async (ids, message) => {
    const { device, link } = setup()
    device.transports = ids.map((id) => ({ id, approval: 'job', enabled: false }))
    await expect(pay(link)).rejects.toMatchObject({ kind: 'absent', message })
    expect(link.getSnapshot().transport).toBeUndefined()
    device.transports.push({ id: 'smartcard', approval: 'session', enabled: true })
    const next = pay(link)
    await typePin(link)
    await next
    expect(link.getSnapshot().transport).toEqual({ id: 'smartcard', approval: 'session', enabled: true })
  })
})

describe('what the user reads', () => {
  it.each([
    ['android', 'Hold the card against the back of your phone.'],
    ['ios', 'Hold the card at the top of your iPhone.'],
  ])('says where to hold the card, how often, and how far it is (%s)', async (platform, hold) => {
    vi.stubGlobal('window', { __ARKADE_NATIVE__: { version: 1, platform } })
    const { device, link } = setup()
    const prompts: SignerPrompt[] = []
    link.subscribe(() => {
      const { prompt } = link.getSnapshot()
      if (prompt && prompt.kind !== 'pin' && prompt !== prompts.at(-1)) prompts.push(prompt)
    })
    device.taps = [Infinity, 1]
    const payment = pay(link, digestJob(11))
    await typePin(link, '0000')
    await typePin(link)
    await payment
    const many = '11 signatures are needed. You may have to hold the card several times.'
    const again = 'Lift the card, then hold it again.'
    const lost = 'The connection to the card was lost. Lift the card, then hold it again.'
    const signing = (done: number, message: string) => ({ kind: 'signing', title, message, done, total: 11 })
    const second = signing(1, 'Signing 2 of 11. Keep the card in place.')
    expect(prompts.slice(0, 6)).toEqual([
      { kind: 'present', title, message: `${hold} ${many}` },
      { kind: 'present', title, message: again },
      signing(0, 'Signing 1 of 11. Keep the card in place.'),
      second,
      { kind: 'present', title, message: lost },
      second,
    ])
    expect(prompts.at(-1)).toEqual(signing(11, 'Signing 11 of 11. Keep the card in place.'))
    expect(device.messages.slice(0, 6)).toEqual(
      prompts.slice(0, 6).map((prompt) => `${title}\n${'message' in prompt && prompt.message}`),
    )
  })

  it('says for a reader where the card belongs', async () => {
    const { device, link } = setup({ approval: 'session' })
    device.late.open = never
    const payment = outcome(pay(link))
    expect(await shown(link, 'present')).toMatchObject({ title, message: 'Insert your card into the reader.' })
    link.cancel()
    await payment
  })
})

describe('the snapshot', () => {
  it('has the transport as soon as it is known, and asking for it shows nothing', async () => {
    const { device, link } = setup()
    await settle()
    expect(link.getSnapshot()).toEqual({
      connected: false,
      waiting: false,
      transport: { id: 'nfc', approval: 'job', enabled: true },
    })
    expect(device.log).toEqual([])
  })

  it('stays the same object until something changes', async () => {
    const { link } = setup()
    await settle()
    const listener = vi.fn()
    const { subscribe, getSnapshot } = link
    const unsubscribe = subscribe(listener)
    const before = getSnapshot()
    link.cancel()
    await link.close()
    link.adopt(recordOf(fakeCard()))
    expect(getSnapshot()).toBe(before)
    expect(listener).not.toHaveBeenCalled()
    await outcome(link.sign(digestJob(1), 'swaps'))
    await outcome(link.sign(digestJob(1), 'swaps'))
    expect(getSnapshot()).not.toBe(before)
    expect(listener).toHaveBeenCalledOnce()
    unsubscribe()
    const payment = pay(link)
    await typePin(link)
    await payment
    expect(getSnapshot().transport).toBe(before.transport)
    expect(listener).toHaveBeenCalledOnce()
  })
})
