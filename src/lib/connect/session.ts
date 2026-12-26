import {
  approvePairing,
  parsePairing,
  relayBus,
  servePairing,
  type ServedPairing,
  type WalletOptions,
} from '@arkade-os/connect'
import { MnemonicIdentity, SingleKey, toXOnlySignerHex } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { generateSecretKey } from 'nostr-tools/pure'
import { getDefaultAddress } from '../address'
import { openPayments } from './payments'
import { createRequests, publicApp, type WalletState } from './requests'
import { endConnection, type ConnectStore } from './store'
import type { AppConnection, AppRequest, Pairing, PairingApp, PairingProblem } from './types'

export interface SessionView {
  pairing?: Pairing
  requests: AppRequest[]
  online: ReadonlySet<string>
  clockWrong: boolean
}

export const emptyView: SessionView = { requests: [], online: new Set(), clockWrong: false }

function problem(error: unknown): PairingProblem {
  if (error instanceof Error) {
    if (error.message.includes('expired')) return 'expired'
    if (error.message.includes('Spending limits')) return 'spending-limit'
    if (error.message.includes('method')) return 'method'
    if (error.message.includes('signing name')) return 'signing-name'
  }
  return 'broken'
}

function samePrefix(a?: string, b?: string) {
  return a && b && (a.startsWith(b) || b.startsWith(a))
}

type Listener = {
  close: () => void
  revoke: () => void
}

export function createSession(
  store: ConnectStore,
  current: () => WalletState,
  notify: (view: SessionView) => void,
  relay = relayBus,
) {
  const { operator, pubkey } = current()
  const key = toXOnlySignerHex(pubkey)
  const network = operator.network
  const operatorPubkey = toXOnlySignerHex(operator.signerPubkey)
  const listeners = new Map<string, Listener>()
  const replying = new Map<string, number>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const prefixes = new Map<string, string[]>()
  const requests = createRequests(store, current, (requests) => update({ requests }), mute)
  let view = emptyView
  let closed = false
  let candidate: string | undefined
  let approval: AbortController | undefined

  function update(partial: Partial<SessionView>) {
    if (!closed) notify((view = { ...view, ...partial }))
  }

  const find = (id: string) => store.read().apps.find((app) => app.id === id)
  function edit(id: string, change: Partial<AppConnection>) {
    if (closed) return
    store.update((state) => ({
      ...state,
      apps: state.apps.map((app) => (app.id === id && !app.ended ? { ...app, ...change } : app)),
    }))
  }

  const online = (id: string, active: boolean) => {
    const next = new Set(view.online)
    if (active) next.add(id)
    else next.delete(id)
    update({ online: next })
  }

  function stop(id: string, by: NonNullable<AppConnection['ended']>['by']) {
    if (closed) return
    store.update((state) => endConnection(state, id, by, Date.now()))
    requests.cancel(id)
    clearTimeout(timers.get(id))
    const listener = listeners.get(id)
    if (listener) {
      // Keep listening briefly so a logout or a revoked request can get its reply.
      listener.revoke()
      timers.set(id, setTimeout(listener.close, 5_000))
    }
    online(id, false)
  }

  function mute(id: string, mutedUntil?: number) {
    edit(id, { mutedUntil })
    if (mutedUntil && mutedUntil > Date.now()) requests.cancel(id)
  }

  function options(id: string, address: string): WalletOptions {
    const identity = current().wallet.identity
    const canSign = identity instanceof SingleKey || identity instanceof MnemonicIdentity
    return {
      alias: 'Arkade Wallet',
      network,
      operatorPubkey,
      payoutAddress: address,
      prefixes,
      signer: {
        xOnlyPublicKey: async () => {
          const actual = await current().wallet.identity.xOnlyPublicKey()
          if (hex.encode(actual) !== key || closed) throw new Error('Wallet changed')
          return actual
        },
        signMessage: canSign ? requests.sign(id) : undefined,
      },
      approve: (request, signal) =>
        request.method === 'connect'
          ? Promise.resolve(
              !closed && candidate !== undefined && view.pairing?.step === 'connecting' && view.pairing.app.id === id,
            )
          : requests.approve(id, request, signal),
      balance: async () => {
        if (!current().ready || closed) throw new Error('Wallet unavailable')
        const { available, settled, preconfirmed, recoverable, assets } = await current().wallet.getBalance()
        return {
          available,
          settled,
          preconfirmed,
          recoverable,
          assets: assets.map(({ assetId, amount }) => ({ assetId, amount: amount.toString() })),
        }
      },
      pay: requests.pay(id),
    }
  }

  function expire({ id, expiresAt }: AppConnection) {
    if (expiresAt === undefined) return
    const schedule = () => {
      const remaining = expiresAt - Date.now()
      if (remaining <= 0) return stop(id, 'time')
      timers.set(id, setTimeout(schedule, Math.min(remaining, 2 ** 31 - 1)))
    }
    clearTimeout(timers.get(id))
    schedule()
  }

  async function serve(app: AppConnection) {
    const { id, binding, secret } = app
    if (!secret || closed) return
    const { relays } = parsePairing(binding.link)
    listeners.get(id)?.close()
    const bus = relay(relays, { onState: (up) => online(id, up) })
    const controller = new AbortController()
    let served: ServedPairing | undefined
    const replied = () => {
      if (controller.signal.aborted) return
      const count = replying.get(id) ?? 0
      if (count > 1) replying.set(id, count - 1)
      else replying.delete(id)
      if (!replying.size) update({})
    }
    const close = () => {
      controller.abort()
      served?.close()
      bus.close()
      listeners.delete(id)
      replying.delete(id)
      online(id, false)
    }
    listeners.set(id, { close, revoke: () => (served ? served.revoke() : close()) })
    try {
      served = await servePairing(bus, hex.decode(secret), binding, options(id, binding.payoutAddress), {
        signal: controller.signal,
        announce: !app.announced,
        isAnswered: (request) => closed || store.read().handled[request] > Date.now(),
        onAnswer: (request, until) => {
          if (closed || controller.signal.aborted) return
          try {
            store.update((state) => ({ ...state, handled: { ...state.handled, [request]: until } }))
          } finally {
            replied()
          }
        },
        onRequest: () => {
          replying.set(id, (replying.get(id) ?? 0) + 1)
          if (view.clockWrong) update({ clockWrong: false })
          if (Date.now() - (find(id)?.lastRequestAt ?? 0) > 10_000) edit(id, { lastRequestAt: Date.now() })
        },
        onLogout: () => stop(id, 'app'),
        onDrop: (reason) => {
          if (reason === 'clock' || reason === 'expired') update({ clockWrong: true })
          if (reason === 'relay') {
            online(id, false)
            replied()
          }
        },
      })
      if (controller.signal.aborted) return served.close()
      if (!app.announced) edit(id, { announced: true })
    } catch (error) {
      if (!controller.signal.aborted) close()
      throw error
    }
  }

  async function start() {
    const unknown = await openPayments(store)
    if (closed) return
    for (const payment of unknown) void requests.check(payment).catch(() => {})
    for (const app of store.read().apps) {
      if (app.signingName) {
        const ids = prefixes.get(app.signingName) ?? []
        prefixes.set(app.signingName, [...ids, app.id])
      }
      if (app.ended) continue
      if (app.expiresAt && app.expiresAt <= Date.now()) {
        stop(app.id, 'time')
        continue
      }
      try {
        const { metadata } = parsePairing(app.binding.link)
        if (
          app.binding.key !== key ||
          metadata.arkade.operatorPubkey !== operatorPubkey ||
          metadata.arkade.network !== network ||
          !app.secret
        ) {
          stop(app.id, 'wallet')
          continue
        }
      } catch {
        stop(app.id, 'wallet')
        continue
      }
      expire(app)
      void serve(app).catch(() => online(app.id, false))
    }
  }

  function leavePairing() {
    const pairing = view.pairing
    candidate = undefined
    approval?.abort()
    if (pairing?.step === 'connecting' || pairing?.step === 'failed') {
      const app = find(pairing.app.id)
      if (app && !app.announced) stop(app.id, 'user')
    }
    update({ pairing: undefined })
  }

  function open(link: string) {
    leavePairing()
    const refuse = (problem: PairingProblem) => update({ pairing: { step: 'refused', problem } })
    try {
      const { pubkey: id, name, request_methods: methods, metadata, relays, expires_at } = parsePairing(link)
      const { arkade } = metadata
      if (find(id)) return refuse('used')
      if (arkade.network !== network) return refuse('network')
      if (arkade.operatorPubkey !== operatorPubkey) return refuse('operator')
      if (arkade.keyMode === 'app' || methods.includes('ark_sign_tx')) return refuse('method')
      const wallet = options(id, '')
      if (methods.includes('ark_sign_message') && !wallet.signer.signMessage) return refuse('method')
      const app: PairingApp = {
        id,
        name,
        relays,
        site: arkade.url,
        methods: methods as PairingApp['methods'],
        signingName: arkade.prefix,
        expiresAt: expires_at && expires_at * 1000,
      }
      const { apps } = store.read()
      candidate = link
      update({
        pairing: {
          step: 'asking',
          app,
          sameName: apps.filter((it) => it.name === name).map(publicApp),
          sameSigningName: apps.filter((it) => samePrefix(it.signingName, app.signingName)).map(publicApp),
        },
      })
    } catch (error) {
      refuse(problem(error))
    }
  }

  async function connect(replace: string[]) {
    const { pairing } = view
    if (!candidate || !(pairing?.step === 'asking' || pairing?.step === 'failed')) return
    const { app } = pairing
    const controller = new AbortController()
    approval = controller
    update({ pairing: { step: 'connecting', app } })
    let connection = find(app.id)
    try {
      if (app.expiresAt && app.expiresAt <= Date.now())
        return update({ pairing: { step: 'refused', problem: 'expired' } })
      if (pairing.step === 'asking') {
        const address = getDefaultAddress(pubkey, operator)
        const binding = await approvePairing(candidate, options(app.id, address), controller.signal)
        controller.signal.throwIfAborted()
        if (find(app.id)) return update({ pairing: { step: 'refused', problem: 'used' } })
        connection = {
          ...app,
          binding,
          secret: hex.encode(generateSecretKey()),
          announced: false,
          createdAt: Date.now(),
        }
        const saved = connection
        try {
          store.update((state) => ({ ...state, apps: [...state.apps, saved] }))
        } catch {
          return update({ pairing: { step: 'refused', problem: 'storage' } })
        }
        expire(connection)
      }
      if (!connection?.secret || connection.ended) return update({ pairing: { step: 'refused', problem: 'used' } })
      await serve(connection)
      controller.signal.throwIfAborted()
      if (find(app.id)?.ended) return update({ pairing: { step: 'refused', problem: 'used' } })
      for (const previous of replace) if (previous !== app.id) stop(previous, 'user')
      update({ pairing: { step: 'connected', connection: publicApp(find(app.id)!) } })
    } catch (error) {
      if (!controller.signal.aborted) {
        update({ pairing: find(app.id) ? { step: 'failed', app } : { step: 'refused', problem: problem(error) } })
      }
    }
  }

  return {
    start,
    isReplying: () => replying.size > 0,
    open,
    connect,
    leavePairing,
    answer: requests.answer,
    dismiss: requests.dismiss,
    mute,
    disconnect: (id: string) => stop(id, 'user'),
    close() {
      closed = true
      approval?.abort()
      for (const timer of timers.values()) clearTimeout(timer)
      for (const listener of listeners.values()) listener.close()
      requests.close()
    },
  }
}
