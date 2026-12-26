import type { ConnectContextProps } from '../../providers/connect'
import type { ConnectAccess } from './access'
import { publicApp, type WalletState } from './requests'
import { createSession, emptyView, type SessionView } from './session'

const LOCK = 'arkade-connect'
type Session = ReturnType<typeof createSession>
export type HostView = Pick<ConnectContextProps, 'host' | 'apps' | 'payments' | keyof SessionView>

export function startHost(access: ConnectAccess, current: () => WalletState, notify: (view: HostView) => void) {
  const store = access.open()
  const channel = new BroadcastChannel(LOCK)
  let session: Session | undefined
  let starting: Session | undefined
  let view = emptyView
  let waiting: AbortController | undefined
  let release: (() => void) | undefined
  let yieldRequested = false
  let grace: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let failed = false
  let pending: string | undefined

  const publish = () => {
    if (closed) return
    const { apps, payments } = store.read()
    notify({
      ...view,
      apps: apps.map(publicApp),
      payments,
      host: failed ? 'none' : session ? 'this-tab' : 'other-tab',
    })
    if (
      session &&
      yieldRequested &&
      !view.pairing &&
      !view.requests.some((r) => r.phase === 'asking' || r.phase === 'working') &&
      !payments.some((p) => p.state === 'sending')
    ) {
      // The SDK publishes replies after the prompt finishes. Let it record the relay's
      // acknowledgement before yielding, but do not strand a tab behind an offline relay.
      if (!session.isReplying()) release?.()
      else grace ??= setTimeout(() => release?.(), 5_000)
    } else {
      clearTimeout(grace)
      grace = undefined
    }
  }

  const unsubscribe = store.subscribe(publish)
  const onStorage = ({ key, newValue }: StorageEvent) => {
    if (key === null || (key === LOCK && newValue === null)) close()
  }
  const acquire = (takeOver: boolean) => {
    if (document.visibilityState !== 'visible') {
      waiting?.abort()
      waiting = undefined
      return
    }
    if (closed || release) return
    if (takeOver) channel.postMessage({ action: 'yield' })
    if (waiting) return
    const controller = new AbortController()
    waiting = controller
    void navigator.locks
      .request(LOCK, { signal: controller.signal }, async () => {
        if (closed || controller.signal.aborted) return
        waiting = undefined
        const hold = new Promise<void>((resolve) => (release = resolve))
        yieldRequested = false
        try {
          // The last write of the previous tab may not have sent its storage event yet.
          store.update((state) => state)
          const leader = createSession(store, current, (next) => {
            view = next
            publish()
          })
          starting = leader
          await leader.start()
          if (closed) return
          starting = undefined
          session = leader
          failed = false
          if (pending) {
            leader.open(pending)
            pending = undefined
          }
          publish()
          await hold
        } finally {
          starting?.close()
          starting = undefined
          session?.close()
          session = undefined
          view = emptyView
          clearTimeout(grace)
          grace = undefined
          release = undefined
          publish()
        }
      })
      .then(() => {
        // Stay in line in case the new leader locks or closes while this tab is still visible.
        if (!closed && !controller.signal.aborted) acquire(false)
      })
      .catch(() => {
        if (closed || controller.signal.aborted) return
        failed = true
        if (pending) view = { ...view, pairing: { step: 'refused', problem: 'storage' } }
        publish()
      })
  }
  const attempt = () => acquire(true)

  channel.onmessage = ({ data }) => {
    if (closed || !release) return
    if (data?.action === 'yield') {
      yieldRequested = true
      publish()
    } else if (session && typeof data?.id === 'string') {
      if (data.action === 'disconnect') session.disconnect(data.id)
      if (data.action === 'mute') session.mute(data.id, data.until)
    }
  }

  function close() {
    if (closed) return
    closed = true
    access.signal.removeEventListener('abort', close)
    document.removeEventListener('visibilitychange', attempt)
    window.removeEventListener('focus', attempt)
    window.removeEventListener('storage', onStorage)
    waiting?.abort()
    clearTimeout(grace)
    unsubscribe()
    starting?.close()
    starting = undefined
    session?.close()
    session = undefined
    release?.()
    channel.close()
    store.close()
    notify({ ...emptyView, apps: [], payments: [], host: 'none' })
  }

  access.signal.addEventListener('abort', close, { once: true })
  document.addEventListener('visibilitychange', attempt)
  window.addEventListener('focus', attempt)
  window.addEventListener('storage', onStorage)
  attempt()
  publish()

  return {
    close,
    open(link: string) {
      if (closed) return
      if (session) return session.open(link)
      pending = link
      view = { ...view, pairing: { step: 'refused', problem: failed ? 'storage' : 'other-tab' } }
      publish()
    },
    leavePairing() {
      pending = undefined
      if (session) return session.leavePairing()
      view = { ...view, pairing: undefined }
      publish()
    },
    connect: (replace: string[]) => session?.connect(replace),
    answer: (id: string, yes: boolean) => session?.answer(id, yes),
    dismiss: (id: string) => session?.dismiss(id),
    mute(id: string, until?: number) {
      if (session) session.mute(id, until)
      else channel.postMessage({ action: 'mute', id, until })
    },
    async disconnect(id: string) {
      if (session) return session.disconnect(id)
      if (closed) throw new Error('Wallet closed')
      return new Promise<void>((resolve, reject) => {
        const stop = store.subscribe(() => {
          if (store.read().apps.some((a) => a.id === id && a.ended)) {
            stop()
            clearTimeout(timer)
            resolve()
          }
        })
        const timer = setTimeout(() => {
          stop()
          reject(new Error('No response from the other tab'))
        }, 5_000)
        channel.postMessage({ action: 'disconnect', id })
      })
    },
  }
}
