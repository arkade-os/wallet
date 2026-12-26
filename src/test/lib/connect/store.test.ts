import { closeDatabase } from '@arkade-os/sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cashSecretCipher } from '../../../lib/arkadeCashSecret'
import { endConnection, openConnectStore } from '../../../lib/connect/store'
import type { AppConnection, AppPayment } from '../../../lib/connect/types'
import { disk, openFakeDatabase } from './fakeDatabase'

vi.mock('@arkade-os/sdk', async (load) => ({
  ...(await load<object>()),
  openDatabase: () => openFakeDatabase(),
  closeDatabase: vi.fn(),
}))

const KEY = 'arkade-connect'
const SECRET = new Uint8Array(32).fill(7)

const app = (over: Partial<AppConnection> = {}): AppConnection => ({
  id: 'aa'.repeat(32),
  secret: '5e'.repeat(32),
  binding: { link: 'arkade+walletauth://', key: 'bb'.repeat(32), payoutAddress: 'tark1payout' },
  name: 'Corner Shop',
  methods: ['get_info', 'ark_pay'],
  createdAt: 1,
  announced: true,
  ...over,
})

const payment = (id: string, state: AppPayment['state'] = 'sent'): AppPayment => ({
  id,
  app: app().id,
  address: 'tark1shop',
  amount: 250,
  fee: 0,
  state,
  coins: [{ txid: 'cc'.repeat(32), vout: 0 }],
  validUntil: 100,
  createdAt: 1,
})

const addApp = (over?: Partial<AppConnection>) => (state: { apps: AppConnection[] }) =>
  ({ ...state, apps: [...state.apps, app(over)] }) as never

/** What the browser tells every other tab after a write. */
const tellOtherTab = (key: string | null) => window.dispatchEvent(new StorageEvent('storage', { key }))

beforeEach(() => {
  localStorage.clear()
  disk.clear()
})

describe('Connect store', () => {
  it('starts empty and finds everything again after a restart', () => {
    const store = openConnectStore(SECRET)
    expect(store.read()).toEqual({ apps: [], payments: [], handled: {} })

    store.update((state) => ({ ...state, apps: [app()], payments: [payment('one')] }))

    expect(openConnectStore(SECRET).read()).toEqual({ apps: [app()], payments: [payment('one')], handled: {} })
  })

  it('keeps names and keys out of the plain storage', () => {
    openConnectStore(SECRET).update(addApp())

    const raw = localStorage.getItem(KEY)
    expect(raw).toBeTruthy()
    expect(raw).not.toContain(app().name)
    expect(raw).not.toContain(app().secret)
  })

  it('returns the same object and stays silent until something changed', () => {
    const store = openConnectStore(SECRET)
    const listener = vi.fn()
    const stop = store.subscribe(listener)
    const before = store.read()

    store.update((state) => state)
    expect(store.read()).toBe(before)
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(listener).not.toHaveBeenCalled()

    store.update(addApp())
    expect(store.read()).not.toBe(before)
    expect(store.read()).toBe(store.read())
    expect(listener).toHaveBeenCalledTimes(1)

    stop()
    store.update(addApp({ id: 'other' }))
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('throws and changes nothing if the browser refuses the write', () => {
    const store = openConnectStore(SECRET)
    store.update(addApp())
    const listener = vi.fn()
    store.subscribe(listener)
    const before = store.read()
    const raw = localStorage.getItem(KEY)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })

    expect(() => store.update((state) => ({ ...state, payments: [payment('one')] }))).toThrow('full')

    expect(store.read()).toBe(before)
    expect(localStorage.getItem(KEY)).toBe(raw)
    expect(listener).not.toHaveBeenCalled()
  })

  it.each([
    ['of another key', () => cashSecretCipher(new Uint8Array(32).fill(8)).encrypt('{"apps":[]}')],
    ['of another shape', () => cashSecretCipher(SECRET).encrypt('{"apps":[],"payments":{}}')],
    ['with a damaged payment', () => cashSecretCipher(SECRET).encrypt('{"apps":[],"payments":[{}],"handled":{}}')],
    ['that is damaged', () => 'garbage'],
  ])('refuses a value %s and leaves it alone', (_what, make) => {
    const store = openConnectStore(SECRET)
    const raw = make()
    localStorage.setItem(KEY, raw)

    expect(() => openConnectStore(SECRET)).toThrow()
    expect(() => store.update(addApp())).toThrow()
    tellOtherTab(KEY)

    expect(store.read().apps).toEqual([])
    expect(localStorage.getItem(KEY)).toBe(raw)
  })

  it('reads what another tab wrote', () => {
    const here = openConnectStore(SECRET)
    const listener = vi.fn()
    here.subscribe(listener)
    openConnectStore(SECRET).update(addApp())
    expect(here.read().apps).toEqual([])

    tellOtherTab('config')
    expect(listener).not.toHaveBeenCalled()
    tellOtherTab(KEY)

    expect(here.read().apps).toEqual([app()])
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('adds to what another tab wrote, also before it was told', () => {
    const here = openConnectStore(SECRET)
    openConnectStore(SECRET).update(addApp({ id: 'theirs' }))

    here.update(addApp({ id: 'ours' }))

    expect(
      openConnectStore(SECRET)
        .read()
        .apps.map(({ id }) => id),
    ).toEqual(['theirs', 'ours'])
  })

  it.each([
    ['told', () => tellOtherTab(null), []],
    ['not told yet', () => {}, [app()]],
  ])('writes nothing after a reset in another tab: %s', (_when, tell, apps) => {
    const store = openConnectStore(SECRET)
    store.update(addApp())
    localStorage.clear()
    tell()
    expect(store.read().apps).toEqual(apps)

    expect(() => store.update(addApp())).toThrow('closed')

    expect(store.read().apps).toEqual([])
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('neither writes nor listens after it is closed', async () => {
    const store = openConnectStore(SECRET)
    store.close()
    openConnectStore(SECRET).update(addApp())
    tellOtherTab(KEY)

    expect(store.read().apps).toEqual([])
    expect(() => store.update(addApp())).toThrow('closed')
    await expect(store.flush()).rejects.toThrow('closed')
    await expect(store.flushed()).rejects.toThrow('closed')
    expect(disk.size).toBe(0)
  })

  it('flushes the payments encrypted, and ignores those of an earlier wallet', async () => {
    const store = openConnectStore(SECRET)
    expect(await store.flushed()).toEqual([])
    store.update((state) => ({ ...state, payments: [payment('one')] }))
    await store.flush()

    expect(await store.flushed()).toEqual([payment('one')])
    const [copy] = disk.values()
    expect(copy).toBeTypeOf('string')
    expect(copy).not.toContain(payment('one').address)
    localStorage.clear()
    expect(await openConnectStore(new Uint8Array(32).fill(8)).flushed()).toEqual([])
  })

  it.each(['garbage', cashSecretCipher(SECRET).encrypt('[{}]')])(
    'refuses an unreadable payment journal',
    async (bad) => {
      const store = openConnectStore(SECRET)
      await store.flush()
      const [key] = disk.keys()
      disk.set(key, bad)
      vi.mocked(closeDatabase).mockClear()

      await expect(store.flushed()).rejects.toThrow()

      expect(disk.get(key)).toBe(bad)
      expect(closeDatabase).toHaveBeenCalledExactlyOnceWith(KEY)
    },
  )

  it('keeps every payment id of a live connection until it ends', () => {
    const store = openConnectStore(SECRET)
    const payments = Array.from({ length: 502 }, (_, i) => payment(String(i), i ? 'sent' : 'not-sent'))
    store.update((state) => ({ ...state, apps: [app()], payments }))

    expect(openConnectStore(SECRET).read().payments).toEqual(payments)
    store.update((state) => endConnection(state, app().id, 'user', Date.now()))
    expect(store.read().payments).toEqual(payments.slice(-500))
  })

  it('forgets handled requests after their time', () => {
    const store = openConnectStore(SECRET)
    const later = Date.now() + 60_000

    store.update((state) => ({ ...state, handled: { old: Date.now() - 1, fresh: later } }))

    expect(store.read().handled).toEqual({ fresh: later })
  })

  it('keeps the newest 500 payments and every one whose end nobody knows', () => {
    const store = openConnectStore(SECRET)
    const sent = Array.from({ length: 510 }, (_, i) => payment(`sent-${i}`))

    store.update((state) => ({
      ...state,
      payments: [payment('lost', 'unknown'), payment('running', 'sending'), payment('old', 'not-sent'), ...sent],
    }))

    const kept = openConnectStore(SECRET)
      .read()
      .payments.map(({ id }) => id)
    expect(kept).toHaveLength(502)
    expect(kept.slice(0, 3)).toEqual(['lost', 'running', 'sent-10'])
    expect(kept.at(-1)).toBe('sent-509')
  })
})

describe('endConnection', () => {
  const state = { apps: [app(), app({ id: 'other' })], payments: [], handled: {} }

  it('removes the key of this connection and keeps the rest of it', () => {
    const [ended, other] = endConnection(state, app().id, 'app', 5).apps

    expect(ended).toEqual({ ...app({ ended: { at: 5, by: 'app' } }), secret: undefined })
    expect(JSON.stringify(ended)).not.toContain(app().secret)
    expect(other).toEqual(app({ id: 'other' }))
  })

  it('changes nothing if it has ended before or is not there', () => {
    const ended = endConnection(state, app().id, 'user', 5)

    expect(endConnection(ended, app().id, 'time', 9)).toBe(ended)
    expect(endConnection(state, 'nobody', 'user', 5)).toBe(state)
  })
})
