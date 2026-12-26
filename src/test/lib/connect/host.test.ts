import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createConnectAccess } from '../../../lib/connect/access'
import { startHost, type HostView } from '../../../lib/connect/host'
import type { WalletState } from '../../../lib/connect/requests'
import type { SessionView } from '../../../lib/connect/session'
import type { AppRequest } from '../../../lib/connect/types'

const sessions = vi.hoisted(
  () =>
    [] as {
      close: ReturnType<typeof vi.fn>
      prompt: (open: boolean) => void
      open: ReturnType<typeof vi.fn>
      isReplying: ReturnType<typeof vi.fn>
    }[],
)
const startSession = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../../../lib/connect/session', () => {
  const emptyView = { requests: [], online: new Set<string>(), clockWrong: false }
  return {
    emptyView,
    createSession: (_store: unknown, _current: unknown, show: (view: SessionView) => void) => {
      const session = {
        close: vi.fn(),
        isReplying: vi.fn(() => false),
        start: startSession,
        open: vi.fn(),
        prompt: (open: boolean) => show({ ...emptyView, requests: open ? [{ phase: 'asking' } as AppRequest] : [] }),
      }
      sessions.push(session)
      return session
    },
  }
})

class Channel {
  static all = new Set<Channel>()
  onmessage?: (event: { data: unknown }) => void
  constructor() {
    Channel.all.add(this)
  }
  postMessage(data: unknown) {
    for (const other of Channel.all) if (other !== this) other.onmessage?.({ data })
  }
  close() {
    Channel.all.delete(this)
  }
}

function tab() {
  const access = createConnectAccess(crypto.getRandomValues(new Uint8Array(32)))
  let view: HostView
  const host = startHost(
    access,
    () => ({}) as WalletState,
    (next) => {
      view = next
    },
  )
  cleanup.push(host.close)
  return { host, access, view: () => view }
}

const cleanup: (() => void)[] = []
beforeEach(() => {
  sessions.length = 0
  localStorage.clear()
  vi.stubGlobal('BroadcastChannel', Channel)
  let tail = Promise.resolve()
  const request = vi.fn((_name: string, _options: LockOptions, run: () => Promise<void>) => {
    tail = tail.then(run)
    return tail
  })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } })
})

afterEach(() => {
  for (const stop of cleanup.splice(0)) stop()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'locks')
})

describe('one tab answers the apps', () => {
  it('holds launch links until reading the previous session payments finishes', async () => {
    let restored!: () => void
    startSession.mockImplementationOnce(() => new Promise((resolve) => (restored = resolve)))
    const first = tab()
    await vi.waitFor(() => expect(sessions).toHaveLength(1))
    first.host.open('launch link')
    expect(sessions[0].open).not.toHaveBeenCalled()
    restored()
    await vi.waitFor(() => expect(sessions[0].open).toHaveBeenCalledWith('launch link'))
    expect(first.view().host).toBe('this-tab')
  })

  it('lets a new visible tab take over after a prompt ends, then closes synchronously on lock', async () => {
    const first = tab()
    await vi.waitFor(() => expect(first.view().host).toBe('this-tab'))
    sessions[0].prompt(true)
    const second = tab()
    second.host.open('a link at launch')
    expect(second.view().host).toBe('other-tab')
    expect(sessions).toHaveLength(1)
    sessions[0].isReplying.mockReturnValue(true)
    sessions[0].prompt(false)
    await Promise.resolve()
    expect(sessions).toHaveLength(1)
    sessions[0].isReplying.mockReturnValue(false)
    sessions[0].prompt(false)
    await vi.waitFor(() => expect(second.view().host).toBe('this-tab'))
    expect(first.view().host).toBe('other-tab')
    expect(sessions[0].close).toHaveBeenCalledOnce()
    expect(sessions[1].open).toHaveBeenCalledWith('a link at launch')
    second.access.close()
    expect(sessions[1].close).toHaveBeenCalledOnce()
    expect(() => second.access.open()).toThrow()
    expect(second.view().host).toBe('none')
    await vi.waitFor(() => expect(first.view().host).toBe('this-tab'))
  })

  it('does not open a session when a waiting tab locks or when another tab resets the wallet', async () => {
    const first = tab()
    await vi.waitFor(() => expect(first.view().host).toBe('this-tab'))
    sessions[0].prompt(true)
    const other = tab()
    other.access.close()
    window.dispatchEvent(new StorageEvent('storage', { key: null }))
    expect(sessions[0].close).toHaveBeenCalledOnce()
    expect(first.view().host).toBe('none')
    await Promise.resolve()
    expect(sessions).toHaveLength(1)
    expect(Channel.all.size).toBe(0)
  })

  it('asks for the lock only while visible', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const first = tab()
    expect(navigator.locks.request).not.toHaveBeenCalled()
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(first.view().host).toBe('this-tab'))
    expect(navigator.locks.request).toHaveBeenCalledOnce()
  })
})
