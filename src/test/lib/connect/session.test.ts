// @vitest-environment node
import { pairingLink, pairWallet, type EventBus, type MessageParams } from '@arkade-os/connect'
import { ArkAddress, SingleKey, type WalletBalance } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { matchFilter } from 'nostr-tools/filter'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WalletState } from '../../../lib/connect/requests'
import { createSession, emptyView } from '../../../lib/connect/session'
import type { ConnectState, ConnectStore } from '../../../lib/connect/store'
import { saveTransactionActivityMetadata } from '../../../lib/storage'
import type { OperatorInfo } from '../../../providers/operator'

vi.mock('../../../lib/storage', () => ({ saveTransactionActivityMetadata: vi.fn() }))
vi.mock('../../../lib/contacts', () => ({ contactDisplayNameForAddress: vi.fn() }))
vi.mock('../../../lib/logs', () => ({ consoleError: vi.fn() }))

const clean: (() => void)[] = []
afterEach(() => {
  for (const close of clean.splice(0)) close()
  vi.useRealTimers()
})

const txid = '21'.repeat(32)
const message: MessageParams = {
  fields: [{ name: 'price', size: 2, value: '42', type: 'uint', display: { format: 'sats' } }],
}

async function setup() {
  const identity = SingleKey.fromRandomBytes()
  const operatorKey = await SingleKey.fromRandomBytes().xOnlyPublicKey()
  const operator = {
    network: 'regtest',
    url: 'https://operator.test',
    signerPubkey: hex.encode(operatorKey),
    unilateralExitDelay: 512n,
    dust: 330n,
    vtxoMinAmount: 1n,
    vtxoMaxAmount: -1n,
  } as OperatorInfo
  const send = vi.fn(async () => txid)
  const balance = {
    available: 2_000,
    settled: 2_000,
    preconfirmed: 0,
    recoverable: 0,
    assets: [],
  } as unknown as WalletBalance
  type Coin = Awaited<ReturnType<WalletState['wallet']['getSpendableVtxos']>>[number]
  const coin = { txid: '11'.repeat(32), vout: 0, value: 2_000 } as Coin
  const wallet = {
    identity,
    send,
    getBalance: vi.fn(async () => balance),
    getSpendableVtxos: async () => [coin],
  }
  const state: WalletState = {
    wallet,
    operator,
    pubkey: hex.encode(await identity.compressedPublicKey()),
    ready: true,
    reload: vi.fn(async () => {}),
  }
  const payment = {
    id: '32'.repeat(16),
    address: new ArkAddress(operatorKey, await SingleKey.fromRandomBytes().xOnlyPublicKey(), 'tark').encode(),
    amount: 1_000,
  }
  let saved: ConnectState = { apps: [], payments: [], handled: {} }
  const store: ConnectStore = {
    read: () => saved,
    update: (fn) => {
      saved = fn(saved)
    },
    subscribe: () => () => {},
    close: () => {},
    flush: vi.fn(async () => {}),
    flushed: async () => [],
  }
  const subscribers = new Set<(event: Event) => void>()
  const published: Event[] = []
  const bus: EventBus = {
    async publish(event) {
      published.push(event)
      for (const handle of [...subscribers]) handle(event)
    },
    subscribe(filter, receive) {
      const handle = (event: Event) => {
        if (matchFilter(filter, event)) receive(event)
      }
      subscribers.add(handle)
      return () => subscribers.delete(handle)
    },
  }
  const relay = vi.fn(() => ({ ...bus, close: vi.fn() }))
  const open = async () => {
    let view = emptyView
    const before = subscribers.size
    const session = createSession(
      store,
      () => state,
      (next) => {
        view = next
      },
      relay,
    )
    clean.push(session.close)
    await session.start()
    const connections = saved.apps.filter((app) => !app.ended).length
    await vi.waitFor(() => expect(subscribers.size).toBe(before + connections))
    return { ...session, view: () => view }
  }
  const session = await open()
  const pair = async (name = 'Cafe', prefix = 'coupon:') => {
    const secret = generateSecretKey()
    const link = pairingLink({
      name,
      pubkey: getPublicKey(secret),
      state: '01'.repeat(16),
      relays: ['wss://relay.test'],
      metadata: { arkade: { network: operator.network, operatorPubkey: operator.signerPubkey, prefix } },
      request_methods: ['get_info', 'get_balance', 'ark_pay', 'ark_sign_message'],
    })
    const app = pairWallet(bus, secret, link, Date.now(), async () => true)
    session.open(link)
    expect(session.view().pairing?.step).toBe('asking')
    const question = session.view().pairing
    await session.connect([])
    expect(session.view().pairing?.step).toBe('connected')
    session.leavePairing()
    const client = await app
    clean.push(client.close)
    return { client, link, id: getPublicKey(secret), question }
  }
  const replay = () => {
    for (const event of published.filter((e) => e.kind === 23194)) for (const handle of [...subscribers]) handle(event)
  }
  return { session, state, store, wallet, send, payment, relay, pair, open, replay, published, bus }
}

describe('connected app sessions', () => {
  it('refuses unsupported links without a socket and connects only after consent', async () => {
    const { session, store, pair, relay } = await setup()
    session.open('arkade+walletauth://bad-key')
    expect(session.view().pairing).toEqual({ step: 'refused', problem: 'broken' })
    expect(relay).not.toHaveBeenCalled()
    const { link, id, client } = await pair()
    expect(relay).toHaveBeenCalledTimes(1)
    expect(store.read().apps[0]).toMatchObject({
      id,
      announced: true,
      binding: { payoutAddress: client.info.arkade.payoutAddress },
    })
    session.open(link)
    expect(session.view().pairing).toEqual({ step: 'refused', problem: 'used' })
    await client.logout()
    expect(store.read().apps[0]).toMatchObject({ secret: undefined, ended: { by: 'app' } })
  })

  it('shows the signed fields and the name collision across apps while reads stay live', async () => {
    const { session, pair } = await setup()
    await pair('First')
    const { client, question } = await pair('Second', 'coupon:offer')
    expect(question).toMatchObject({ sameSigningName: [{ name: 'First', secret: undefined }] })
    const signed = client.signMessage(message)
    await vi.waitFor(() => expect(session.view().requests).toHaveLength(1))
    const [request] = session.view().requests
    expect(request).toMatchObject({
      kind: 'signature',
      phase: 'asking',
      sharedWith: ['First'],
      fields: [{ name: 'price', value: '42', format: 'sats' }],
    })
    await expect(client.balance()).resolves.toMatchObject({ available: 2000 })
    session.answer(request.id, true)
    expect(session.view().requests[0].phase).toBe('working')
    await expect(signed).resolves.toMatchObject({ digest: request.kind === 'signature' ? request.digest : '' })
    expect(session.view().requests[0].phase).toBe('signed')
  })

  it('pays once across duplicate delivery, repeated requests and a restart', async () => {
    const { state, pair, session, send, store, replay, open, payment } = await setup()
    const { client } = await pair()
    const paid = client.pay(payment)
    await vi.waitFor(() => expect(session.view().requests).toHaveLength(1))
    replay()
    expect(send).not.toHaveBeenCalled()
    const [request] = session.view().requests
    expect(request.id).not.toBe(payment.id)
    session.answer(request.id, true)
    session.answer(request.id, true)
    await expect(paid).resolves.toBe(txid)
    expect(store.flush).toHaveBeenCalled()
    expect(state.reload).toHaveBeenCalledOnce()
    expect(saveTransactionActivityMetadata).toHaveBeenCalledWith(txid, { destination: payment.address, networkFee: 0 })
    expect(session.view().requests[0].phase).toBe('paid')
    await expect(client.pay(payment)).resolves.toBe(txid)
    session.close()
    const next = await open()
    await expect(client.pay(payment)).resolves.toBe(txid)
    await expect(client.pay({ ...payment, amount: 345 })).rejects.toMatchObject({ code: 'RESTRICTED' })
    expect(next.view().requests).toHaveLength(0)
    expect(send).toHaveBeenCalledOnce()
  })

  it('keeps a decline final, including after a new start', async () => {
    const { session, pair, payment, open, send } = await setup()
    const { client } = await pair()
    const refused = expect(client.pay(payment)).rejects.toMatchObject({ code: 'USER_REJECTED' })
    await vi.waitFor(() => expect(session.view().requests).toHaveLength(1))
    session.answer(session.view().requests[0].id, false)
    await refused
    session.close()
    const next = await open()
    await expect(client.pay(payment)).rejects.toMatchObject({ code: 'USER_REJECTED' })
    expect(next.view().requests).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
  })

  it('only confirms a refusal when its journal write succeeds', async () => {
    const { session, pair, payment, store, send } = await setup()
    const { client } = await pair()
    vi.mocked(store.flush).mockRejectedValueOnce(new Error('Storage unavailable'))
    const uncertain = expect(client.pay(payment)).rejects.toMatchObject({ code: 'INTERNAL' })
    await vi.waitFor(() => expect(session.view().requests).toHaveLength(1))
    session.answer(session.view().requests[0].id, false)
    await uncertain
    await expect(client.pay(payment)).rejects.toMatchObject({ code: 'USER_REJECTED' })
    expect(store.flush).toHaveBeenCalledTimes(2)
    expect(session.view().requests).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
  })

  it('does not send a second app payment if a duplicate appeared after its review was prepared', async () => {
    const { session, pair, payment, send } = await setup()
    const first = await pair('First')
    const second = await pair('Second')
    const paid = first.client.pay(payment)
    await vi.waitFor(() => expect(session.view().requests).toHaveLength(1))
    const duplicate = expect(second.client.pay(payment)).rejects.toMatchObject({ code: 'PAYMENT_FAILED' })
    await vi.waitFor(() => expect(session.view().requests).toHaveLength(2))
    const [one, two] = session.view().requests
    expect(one.id).not.toBe(two.id)
    session.answer(one.id, true)
    await expect(paid).resolves.toBe(txid)
    session.answer(two.id, true)
    await duplicate
    expect(session.view().requests.map(({ phase }) => phase)).toEqual(['paid', 'not-sent'])
    expect(send).toHaveBeenCalledOnce()

    const another = expect(second.client.pay({ ...payment, id: '00'.repeat(16) })).rejects.toMatchObject({
      code: 'USER_REJECTED',
    })
    await vi.waitFor(() => expect(session.view().requests[2]).toMatchObject({ earlier: { txid, app: first.id } }))
    session.answer(session.view().requests[2].id, false)
    await another
  })

  it('does not disclose insufficient funds before the user closes the request', async () => {
    const { session, pair, payment, send } = await setup()
    const { client } = await pair()
    let resolved = false
    const result = client.pay({ ...payment, amount: 2100 }).catch((error) => {
      resolved = true
      return error.code
    })
    await vi.waitFor(() => expect(session.view().requests[0]).toMatchObject({ problem: 'balance' }))
    expect(resolved).toBe(false)
    session.answer(session.view().requests[0].id, true)
    expect(await result).toBe('INSUFFICIENT_BALANCE')
    expect(send).not.toHaveBeenCalled()
  })

  it('gives a still unanswered payment a fresh prompt after a lock', async () => {
    const { session, pair, payment, open, replay, send } = await setup()
    const { client } = await pair()
    const paid = client.pay(payment)
    await vi.waitFor(() => expect(session.view().requests).toHaveLength(1))
    const first = session.view().requests[0]
    session.close()
    session.answer(first.id, true)
    const next = await open()
    await vi.waitFor(() => {
      replay()
      expect(next.view().requests).toHaveLength(1)
    })
    expect(send).not.toHaveBeenCalled()
    const second = next.view().requests[0]
    expect(second.id).not.toBe(first.id)
    next.answer(second.id, true)
    await expect(paid).resolves.toBe(txid)
    expect(send).toHaveBeenCalledOnce()
  })

  it('cancels the prompt on revoke without sending', async () => {
    const { session, pair, payment, send } = await setup()
    const { id, client } = await pair()
    const revoked = expect(client.pay(payment)).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await vi.waitFor(() => expect(session.view().requests).toHaveLength(1))
    session.disconnect(id)
    session.answer(session.view().requests[0].id, true)
    await revoked
    expect(session.view().requests[0].phase).toBe('ended')
    expect(send).not.toHaveBeenCalled()
  })

  it('removes the service key after an operator change without listening to the old relay', async () => {
    const { session, pair, open, state, store, relay } = await setup()
    await pair()
    session.close()
    state.operator = { ...state.operator, signerPubkey: hex.encode(await SingleKey.fromRandomBytes().xOnlyPublicKey()) }
    await open()
    expect(store.read().apps[0]).toMatchObject({ secret: undefined, ended: { by: 'wallet' } })
    expect(relay).toHaveBeenCalledOnce()
  })

  it('uses the same key on retry after an announcement failed', async () => {
    const { state, bus, session, store } = await setup()
    const secret = generateSecretKey()
    const link = pairingLink({
      name: 'Retry',
      pubkey: getPublicKey(secret),
      state: '32'.repeat(16),
      relays: ['wss://relay.test'],
      metadata: { arkade: { network: state.operator.network, operatorPubkey: state.operator.signerPubkey } },
      request_methods: ['get_info'],
    })
    vi.spyOn(bus, 'publish').mockRejectedValueOnce(new Error('Offline'))
    session.open(link)
    await session.connect([])
    expect(session.view().pairing?.step).toBe('failed')
    const first = store.read().apps[0]
    expect(first.secret).toBeTruthy()
    expect(first.announced).toBe(false)
    const joining = pairWallet(bus, secret, link, Date.now(), async () => true)
    await session.connect([])
    expect(session.view().pairing?.step).toBe('connected')
    const client = await joining
    clean.push(client.close)
    expect(store.read().apps).toMatchObject([{ id: first.id, secret: first.secret, announced: true }])
  })

  it('ends a prompt at its deadline without treating silence as a refusal', async () => {
    const { session, pair, store, payment, send } = await setup()
    const { client } = await pair()
    vi.useFakeTimers()
    const expired = expect(client.pay(payment)).rejects.toMatchObject({ code: 'EXPIRED' })
    await vi.waitFor(() => expect(session.view().requests).toHaveLength(1))
    const [request] = session.view().requests
    await vi.advanceTimersByTimeAsync(request.expiresAt - Date.now() + 1)
    session.answer(request.id, true)
    await expired
    expect(session.view().requests[0].phase).toBe('ended')
    expect(store.read().payments).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
  })

  it('does not send if the wallet locks during the journal write', async () => {
    const { session, pair, store, payment, send } = await setup()
    const { client } = await pair()
    let resume!: () => void
    vi.mocked(store.flush).mockImplementationOnce(() => new Promise((resolve) => (resume = resolve)))
    const stopped = expect(client.pay(payment)).rejects.toThrow()
    await vi.waitFor(() => expect(session.view().requests).toHaveLength(1))
    session.answer(session.view().requests[0].id, true)
    await vi.waitFor(() => expect(store.flush).toHaveBeenCalledOnce())
    session.close()
    client.close()
    resume()
    await stopped
    await vi.waitFor(() => expect(store.read().payments[0].state).toBe('not-sent'))
    expect(send).not.toHaveBeenCalled()
  })

  it('limits repeated prompts per app and shows the mute in the saved connection', async () => {
    const { session, pair, store } = await setup()
    const { client } = await pair()
    for (let i = 0; i < 10; i++) {
      const no = expect(client.signMessage(message)).rejects.toMatchObject({ code: 'USER_REJECTED' })
      await vi.waitFor(() => expect(session.view().requests[0]?.phase).toBe('asking'))
      const [request] = session.view().requests
      session.answer(request.id, false)
      session.dismiss(request.id)
      await no
    }
    await expect(client.signMessage(message)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    expect(store.read().apps[0].mutedUntil).toBeGreaterThan(Date.now())
    expect(session.view().requests).toHaveLength(0)
  })
})
