import { beforeEach, expect, it, vi } from 'vitest'
import { generateSecretKey, type Event, type SimplePool } from 'nostr-tools'
import { createContactSession, listenForRequests } from '../../lib/contactRequests'

const { subscribe, relays } = vi.hoisted(() => ({
  subscribe: vi.fn<SimplePool['subscribe']>(),
  relays: ['wss://relay.example'],
}))
vi.mock('../../lib/nostr', () => ({
  nostrRelayUrls: relays,
  sharedNostrPool: () => ({ subscribe }),
}))

beforeEach(() => {
  relays.length = 1
  subscribe.mockReset().mockImplementation(() => ({ close: vi.fn() }))
})

const page = (i: number) => subscribe.mock.calls[i][2]
const filter = (i: number) => subscribe.mock.calls[i][1]
const closed = (i: number) => subscribe.mock.results[i].value.close
const emit = (i: number, id: string, created_at: number) => page(i).onevent!({ id, created_at } as Event)
const time = Math.floor(Date.now() / 1000)

function open() {
  const session = createContactSession(generateSecretKey(), 'regtest')
  const receive = vi.fn()
  const issue = vi.fn()
  const peer = { address: 'mine', key: session.pubkey }
  const request = {
    id: 'request',
    from: { address: 'peer', key: 'sender' },
    to: peer,
    amount: 10,
    note: '',
    created: time,
  }
  vi.spyOn(session, 'decode').mockImplementation((e) => (e.id === 'valid' ? request : undefined))
  const stop = listenForRequests(session, peer.address, [], receive, issue)
  return { receive, issue, stop, session }
}

it('pages past a full batch of unrelated envelopes, including the boundary second, and keeps live delivery', async () => {
  const { receive, issue, stop, session } = open()
  for (let i = 0; i < 200; i++) emit(0, String(i), time - i)
  page(0).oneose!()
  await Promise.resolve()
  expect(filter(1)).toMatchObject({ since: filter(0).since, until: time - 199 })
  emit(1, '199', time - 199)
  emit(1, 'valid', time - 200)
  page(1).oneose!()
  await Promise.resolve()
  expect(receive).toHaveBeenCalledOnce()
  expect(session.decode).toHaveBeenCalledTimes(201)
  expect(closed(1)).toHaveBeenCalledOnce()
  expect(closed(0)).not.toHaveBeenCalled()
  page(2).oneose!()
  await Promise.resolve()
  expect(subscribe).toHaveBeenCalledTimes(3)
  expect(issue).not.toHaveBeenCalled()
  emit(0, 'live', time)
  expect(session.decode).toHaveBeenCalledTimes(202)
  stop()
  expect(closed(0)).toHaveBeenCalledOnce()
})

it('reports an incomplete history at the page budget and does not keep querying', async () => {
  const { issue, stop } = open()
  for (let i = 0; i < 5; i++) {
    emit(i, String(i), time - i)
    page(i).oneose!()
    await Promise.resolve()
  }
  expect(issue).toHaveBeenCalledWith('partial')
  expect(subscribe).toHaveBeenCalledTimes(5)
  stop()
})

it('pages each relay independently, deduplicates shared history and reports a partial outage', async () => {
  relays.push('wss://another.example')
  const { receive, issue, stop } = open()
  emit(0, 'valid', time)
  emit(1, 'valid', time)
  emit(1, 'other', time - 50)
  page(0).oneose!()
  page(1).oneose!()
  await Promise.resolve()
  expect(receive).toHaveBeenCalledOnce()
  expect(subscribe.mock.calls[2][0]).toEqual([relays[0]])
  expect(subscribe.mock.calls[3][0]).toEqual([relays[1]])
  expect(filter(2).until).toBe(time - 1)
  expect(filter(3).until).toBe(time - 51)
  page(0).onclose!([])
  expect(issue).toHaveBeenLastCalledWith('partial')
  page(1).onclose!([])
  expect(issue).toHaveBeenLastCalledWith('offline')
  stop()
})

it('reports a saturated timestamp and still looks for older requests, then stops all pages on lock', async () => {
  const { session, issue, receive } = open()
  for (let i = 0; i < 2; i++) {
    for (let j = 0; j < 200; j++) emit(i, String(j), time)
    page(i).oneose!()
    await Promise.resolve()
  }
  expect(issue).toHaveBeenCalledWith('partial')
  expect(filter(2).until).toBe(time - 1)
  session.close()
  expect(closed(0)).toHaveBeenCalledOnce()
  expect(closed(2)).toHaveBeenCalledOnce()
  emit(2, 'valid', time - 10)
  page(2).oneose!()
  await Promise.resolve()
  expect(receive).not.toHaveBeenCalled()
  expect(subscribe).toHaveBeenCalledTimes(3)
})

it('stops at the lower time boundary and reports a disconnected live relay', async () => {
  const { issue, stop } = open()
  emit(0, 'valid', filter(0).since!)
  page(0).oneose!()
  await Promise.resolve()
  expect(subscribe).toHaveBeenCalledOnce()
  expect(issue).not.toHaveBeenCalled()
  page(0).onclose!([])
  expect(issue).toHaveBeenCalledWith('offline')
  stop()
  expect(closed(0)).not.toHaveBeenCalled()
})

it('does not continue a page when the relay closes before delivering its history', async () => {
  const { issue, stop } = open()
  emit(0, 'valid', time)
  page(0).oneose!()
  await Promise.resolve()
  emit(1, 'other', time - 1)
  page(1).oneose!()
  page(1).onclose!([])
  await Promise.resolve()
  expect(subscribe).toHaveBeenCalledTimes(2)
  expect(issue).toHaveBeenCalledWith('partial')
  expect(closed(0)).not.toHaveBeenCalled()
  stop()
})
