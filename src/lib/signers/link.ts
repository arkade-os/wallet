import type { NetworkName } from '@arkade-os/sdk'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { translate } from '../i18n'
import { getActiveLanguage } from '../language'
import { isNativeIOS } from '../nativePlatform'
import { sleep } from '../sleep'
import { orAbort } from './abort'
import {
  SignerError,
  signerErrorOf,
  type NewSigner,
  type OpenSigner,
  type PinRule,
  type SignatureSlot,
  type SignerDriver,
  type SignerKey,
  type SignerLink,
  type SignerLinkState,
  type SignerPrompt,
  type SignerRecordV1,
  type SignerRunOptions,
  type SignerSession,
  type SignerTransport,
  type SignerUser,
  type SigningJob,
} from './types'

const CLOSE_LIMIT_MS = 5_000
const LINGER_MS = 2_000
const MANY_SIGNATURES = 10

const t = (key: string, params?: Record<string, string | number>): string => translate(getActiveLanguage(), key, params)

/** An action of the user. The reason of its aborted `controller` is the error of all its later requests. */
type Run = {
  readonly title: string
  readonly swaps: boolean
  readonly controller: AbortController
  create?: NewSigner
  keptCode?: boolean
  /** Without a record: the key of the first session, so that nobody swaps the card in between. */
  key?: string
  acceptOther: boolean
  /** A phone may see a card again only after it was lifted. */
  tap: 'first' | 'again' | 'lost'
  /** How often a lost device is asked for again. */
  retries: number
  done: number
  total: number
}

/** What one call of the driver gets. `at` are the places of its slots in the whole job. */
type Unit = { job: SigningJob; at: number[] }

function unitsOf({ slots, psbts }: SigningJob, signs: SignerDriver['signs']): Unit[] {
  const places = slots.map((_, place) => place)
  if (signs === 'digest') return places.map((place) => ({ job: { slots: [slots[place]] }, at: [place] }))
  if (signs === 'bundle') return [{ job: { slots, psbts }, at: places }]
  return [...new Set(slots.map(({ source }) => source?.psbt))].map((psbt) => {
    const at = places.filter((place) => slots[place].source?.psbt === psbt)
    const own = at.map((place) => slots[place])
    if (psbt === undefined) return { job: { slots: own }, at }
    const moved = own.map((slot) => ({ ...slot, source: slot.source && { ...slot.source, psbt: 0 } }))
    return { job: { slots: moved, psbts: psbts?.slice(psbt, psbt + 1) }, at }
  })
}

const isValid = (slot: SignatureSlot, signature: Uint8Array | undefined, publicKey: Uint8Array): boolean =>
  signature?.length === 64 &&
  (slot.needs === 'ecdsa'
    ? secp256k1.verify(signature, slot.digest, publicKey, { prehash: false })
    : schnorr.verify(signature, slot.digest, publicKey.slice(1)))

const toSignerError = (error: unknown): SignerError =>
  signerErrorOf(error) ?? new SignerError('failed', undefined, { cause: error })

/** For the end of a session. A new session ends an old one anyway, so a driver that hangs may not hold it up. */
const limited = (closed: Promise<unknown>): Promise<unknown> =>
  Promise.race([closed, sleep(CLOSE_LIMIT_MS)]).catch(() => undefined)

export function createSignerLink({ driver, network }: { driver: SignerDriver; network: NetworkName }): SignerLink {
  const listeners = new Set<() => void>()
  let state: SignerLinkState = { connected: false, waiting: false }
  let record: SignerRecordV1 | undefined
  let save: ((record: SignerRecordV1) => void) | undefined
  let current: Run | undefined
  let session: SignerSession | undefined
  /** Somebody holds this card to a phone, so its session may not outlive the action. */
  let held = false
  /** The permit of work without an action. It ends with the session. */
  let background = new AbortController()
  /** The only place where the PIN is kept. */
  let typed: Pick<OpenSigner, 'pin' | 'lastTry'> = {}
  let queue: Promise<unknown> = Promise.resolve()
  let closing: Promise<unknown> = Promise.resolve()
  let linger: ReturnType<typeof setTimeout> | undefined

  function publish(change: Partial<SignerLinkState>): void {
    const next = { ...state, ...change }
    if ((Object.keys(next) as (keyof SignerLinkState)[]).every((key) => next[key] === state[key])) return
    state = next
    listeners.forEach((listener) => listener())
  }

  /** The only way to a prompt, so an action that has ended shows nothing. */
  function show(run: Run, prompt: SignerPrompt): void {
    run.controller.signal.throwIfAborted()
    publish({ prompt })
  }

  function endBackground(cause?: SignerError): void {
    background.abort(new SignerError('refused', undefined, { cause }))
    background = new AbortController()
  }

  function drop(reason?: SignerError): void {
    if (!session) return
    closing = limited(session.close({ success: !reason, message: reason?.message }))
    session = undefined
    endBackground(reason)
    publish({ connected: false })
  }

  /** Ends the permit of an action: what still waits and what comes later fails with `reason`. */
  function stop(run: Run, reason: SignerError): void {
    run.controller.abort(reason)
    run.create = undefined
    typed = {}
    publish({ prompt: undefined })
    if (held) drop(reason)
  }

  /** One after the other. Every `await` of a turn has to end with `signal`, otherwise a driver could block the queue. */
  function inTurn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const turn = queue.then(() => {
      clearTimeout(linger)
      signal.throwIfAborted()
      return work()
    })
    queue = turn.then(rest, rest)
    return orAbort(turn, signal)
  }

  function rest(): void {
    linger = setTimeout(() => {
      publish({ prompt: undefined })
      if (held) drop()
    }, LINGER_MS)
  }

  async function findTransport(): Promise<SignerTransport> {
    const all = await driver.transports()
    const found = all.find(({ enabled }) => enabled)
    if (JSON.stringify(found) !== JSON.stringify(state.transport)) publish({ transport: found })
    if (found) return found
    const off = all[0]?.id
    if (off === 'nfc') throw new SignerError('absent', t('smartcard.nfcOff'))
    throw new SignerError('absent', off ? t('smartcard.readerOff') : t('smartcard.unavailable'))
  }

  function howToPresent(run: Run, transport: SignerTransport): string {
    if (transport.id === 'smartcard') return t('smartcard.insert')
    if (run.tap === 'lost') return t('smartcard.lost')
    if (run.tap === 'again') return t('smartcard.again')
    const hold = isNativeIOS() ? t('smartcard.holdIphone') : t('smartcard.holdAndroid')
    return run.total > MANY_SIGNATURES ? `${hold} ${t('smartcard.many', { count: run.total })}` : hold
  }

  function showProgress(run: Run): string {
    const message = t('smartcard.progress', { count: Math.min(run.done + 1, run.total), total: run.total })
    show(run, { kind: 'signing', title: run.title, message, done: run.done, total: run.total })
    return `${run.title}\n${message}`
  }

  async function askPin(run: Run, rule: PinRule, triesLeft?: number, wrong = false): Promise<void> {
    const { title, controller } = run
    const answer = new Promise<string>((submit) => show(run, { kind: 'pin', title, rule, triesLeft, wrong, submit }))
    const pin = await orAbort(answer, controller.signal)
    controller.signal.throwIfAborted()
    typed = { pin, lastTry: triesLeft === 1 }
  }

  async function open(run: Run): Promise<SignerSession> {
    const { title, create } = run
    const { signal } = run.controller
    const transport = state.transport ?? (await orAbort(findTransport(), signal))
    await orAbort(closing, signal)
    const message = howToPresent(run, transport)
    show(run, { kind: 'present', title, message })
    const { acceptOther } = run
    const options = { transport, network, record, ...typed, acceptOther, message: `${title}\n${message}`, signal }
    const opening = create ? driver.create!.run({ ...options, ...create, ...typed }) : driver.open(options)
    const opened = await orAbort(opening, signal).catch((error: unknown) => {
      closing = limited(opening.then((late) => late.close()))
      throw error
    })
    // From here on it is ours, so that whatever goes wrong now closes it.
    session = opened
    held = transport.approval === 'job'
    signal.throwIfAborted()
    const key = hex.encode(opened.publicKey)
    if (key !== (record?.publicKey ?? (run.key ??= key))) throw new SignerError('wrong-signer')
    typed = { pin: typed.pin ?? create?.pin }
    run.create = undefined
    run.keptCode ||= opened.keptCode
    run.acceptOther = false
    run.tap = 'again'
    if (record && opened.driverState && opened.driverState !== record.driverState) {
      record = { ...record, driverState: opened.driverState }
      save?.(record)
    }
    publish({ connected: true })
    return opened
  }

  /** Does what helps after `error`, so that the next try can work. If nothing helps, the action ends with it. */
  async function recover(run: Run, error: SignerError): Promise<void> {
    const { title, controller } = run
    controller.signal.throwIfAborted()
    const { triesLeft, wrongPin, canAccept } = error.detail
    run.tap = error.kind === 'absent' ? 'lost' : 'again'
    if (error.kind === 'absent' && run.retries-- > 0) return
    if (error.kind === 'locked' && triesLeft !== 0) {
      typed = {}
      if (driver.pin) return askPin(run, driver.pin, triesLeft, wrongPin)
      const unlocked = new Promise<void>((retry) => show(run, { kind: 'unlock', title, retry }))
      await orAbort(unlocked, controller.signal)
    } else if (error.kind === 'wrong-signer' && canAccept) {
      const accepted = new Promise<void>((accept) => show(run, { kind: 'other-signer', title, accept }))
      await orAbort(accepted, controller.signal)
      run.acceptOther = true
      // The user confirmed the last try of the first card, not of this one.
      typed = { ...typed, lastTry: false }
    } else {
      stop(run, error)
      throw error
    }
  }

  async function withDevice<T>(run: Run, use: (device: SignerSession) => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await use(session ?? (await open(run)))
      } catch (error) {
        const reason = toSignerError(error)
        drop(reason)
        await recover(run, reason)
      }
    }
  }

  const actionOf = (by: SignerUser): Run | undefined =>
    current && (by === 'wallet' || current.swaps) ? current : undefined

  /** The only gate to the device. Work without an action opens nothing: it needs a session that is open anyway. */
  async function request<T>(
    run: Run | undefined,
    use: (device: SignerSession, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (run) {
      const { signal } = run.controller
      return inTurn(signal, () => withDevice(run, (device) => use(device, signal)))
    }
    const { signal } = background
    const device = session
    try {
      if (!device || held) throw new SignerError('refused')
      return await inTurn(signal, async () => {
        try {
          return await use(device, signal)
        } catch (error) {
          drop(toSignerError(error))
          throw error
        }
      })
    } catch (error) {
      publish({ waiting: true })
      throw error
    }
  }

  async function sign(job: SigningJob, by: SignerUser): Promise<readonly Uint8Array[]> {
    const { slots } = job
    if (!slots.length) return []
    const proved = record?.capabilities
    if (proved && !slots.every(({ needs }) => proved.includes(needs))) throw new SignerError('unsupported')
    const run = actionOf(by)
    if (run) run.total += slots.length
    const signatures: Uint8Array[] = []
    const units = unitsOf(job, driver.signs)
    // After a lost device this goes on with the units that are left.
    await request(run, async (device, signal) => {
      for (; units.length; units.shift()) {
        const [{ job: unit, at }] = units
        const message = run ? showProgress(run) : ''
        signal.throwIfAborted()
        const answer = await orAbort(device.sign(structuredClone(unit), { signal, message }), signal)
        const complete = answer.length === at.length
        if (!complete || !at.every((place, index) => isValid(slots[place], answer[index], device.publicKey)))
          throw new SignerError('invalid-result')
        at.forEach((place, index) => (signatures[place] = answer[index]))
        if (!run) continue
        run.done += at.length
        // Two sessions in a row without a signature end the action. This one has one.
        run.retries = 2
      }
      if (run) showProgress(run)
    })
    return signatures
  }

  async function connect(): Promise<SignerKey> {
    const run = actionOf('wallet')
    return request(run, async ({ publicKey, capabilities, driverState, keptCode }) => {
      return { publicKey, capabilities, driverState, keptCode: keptCode || run?.keptCode }
    })
  }

  async function unlock(run: Run): Promise<void> {
    // An open session must not answer for the device that is set up now.
    if (run.create) drop()
    if (!session) {
      const transport = await orAbort(findTransport(), run.controller.signal)
      if (transport.approval === 'session') await withDevice(run, async () => undefined)
      else if (driver.pin && !run.create) await askPin(run, driver.pin)
    }
    publish({ prompt: undefined })
  }

  async function run<T>(title: string, action: () => Promise<T>, options: SignerRunOptions = {}): Promise<T> {
    if (current) throw new SignerError('busy')
    if (!driver.networks.includes(network)) throw new SignerError('unsupported', t('smartcard.otherNetwork'))
    const { swaps = false, create } = options
    const controller = new AbortController()
    const mine: Run = {
      title,
      swaps,
      controller,
      create,
      key: create || !session ? undefined : hex.encode(session.publicKey),
      acceptOther: false,
      tap: 'first',
      retries: 1,
      done: 0,
      total: 0,
    }
    current = mine
    if (swaps) publish({ waiting: false })
    try {
      if (create || !session) await inTurn(controller.signal, () => unlock(mine))
      controller.signal.throwIfAborted()
      return await action()
    } finally {
      if (held) drop()
      // Requests that the action left behind have no permit any more.
      stop(mine, new SignerError('cancelled'))
      current = undefined
    }
  }

  function cancel(): void {
    const reason = new SignerError('cancelled')
    if (current) stop(current, reason)
    // Otherwise a driver that hangs in work without an action would block the next one.
    endBackground(reason)
  }

  async function close(): Promise<void> {
    cancel()
    drop()
    await queue
    await closing
  }

  function adopt(next: SignerRecordV1, onChange?: (record: SignerRecordV1) => void): void {
    record = next
    save = onChange
    if (session && hex.encode(session.publicKey) !== next.publicKey) drop()
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  findTransport().catch(() => undefined)

  return { driver, subscribe, getSnapshot: () => state, adopt, run, connect, sign, cancel, close }
}
