// @vitest-environment node
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createServer, type AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getNetwork } from '@arkade-os/sdk'
import { NativeElectrumProvider } from '../../lib/nativeElectrum'

// The client brings a socket library along, which also has the server side.
const { WebSocketServer } = createRequire(createRequire(import.meta.url).resolve('ws-electrumx-client'))('ws')

const address = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'
const payment = `0200000001${'11'.repeat(32)}0000000000ffffffff01e803000000000000160014751e76e8199196d454941c45d1b3a323f1433bd600000000`
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest()
const paymentId = sha256(sha256(Buffer.from(payment, 'hex')))
  .reverse()
  .toString('hex')

let port: number
let server: any
let provider: any
let subscribed: Set<string>
let subscriptions: number
let history: { tx_hash: string; height: number }[]

const startServer = async () => {
  server = new WebSocketServer({ port, host: '127.0.0.1' })
  await once(server, 'listening')
  server.on('connection', (socket: any) => {
    subscribed = new Set()
    socket.on('message', (data: Buffer) => {
      const { id, method, params } = JSON.parse(data.toString())
      const answers: Record<string, () => unknown> = {
        'blockchain.scripthash.listunspent': () => [],
        'blockchain.scripthash.get_history': () => history,
        'blockchain.transaction.get': () => payment,
        'blockchain.scripthash.unsubscribe': () => subscribed.delete(params[0]),
        'blockchain.scripthash.subscribe': () => {
          subscriptions++
          subscribed.add(params[0])
          return history.length ? 'paid' : null
        },
      }
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, result: answers[method]() }))
    })
  })
}

const stopServer = async () => {
  for (const socket of server.clients) socket.terminate()
  await new Promise((resolve) => server.close(resolve))
  await vi.waitFor(() => expect(provider.ws.isConnected()).toBe(false))
}

const receivePayment = () => {
  history = [{ tx_hash: paymentId, height: 0 }]
  for (const socket of server.clients)
    for (const script of subscribed)
      socket.send(
        JSON.stringify({ jsonrpc: '2.0', method: 'blockchain.scripthash.subscribe', params: [script, 'paid'] }),
      )
}

const startApp = () => (provider = new NativeElectrumProvider(`ws://127.0.0.1:${port}`, getNetwork('mutinynet')))

/** Runs the faked timers while the sockets work in real time. */
const settle = async <T>(work: Promise<T>): Promise<T> => {
  const done = vi.fn()
  work.then(done, done)
  await vi.waitFor(() => expect(done).toHaveBeenCalled(), { timeout: 5_000 })
  return work
}

beforeEach(async () => {
  const reserved = createServer().listen(0, '127.0.0.1')
  await once(reserved, 'listening')
  port = (reserved.address() as AddressInfo).port
  await new Promise((resolve) => reserved.close(resolve))
  subscribed = new Set()
  subscriptions = 0
  history = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
  await stopServer()
  vi.useRealTimers()
})

describe('the connection', () => {
  it('fails at once when the app starts offline, and works again when the server is back', async () => {
    startApp()
    await expect(settle(provider.getCoins(address))).rejects.toThrow('not reachable')
    await expect(settle(provider.getChainTip())).rejects.toThrow('not reachable')
    await startServer()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await settle(provider.getCoins(address))).toEqual([])
  })

  it('survives an outage that lasts longer than one attempt', async () => {
    await startServer()
    startApp()
    await settle(provider.getCoins(address))
    await stopServer()
    await expect(settle(provider.getCoins(address))).rejects.toThrow('not reachable')
    await startServer()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await settle(provider.getCoins(address))).toEqual([])
  })

  it('does not wait forever for a server that never answers', async () => {
    const silent = createServer().listen(port, '127.0.0.1')
    await once(silent, 'listening')
    startApp()
    const [socket] = await once(silent, 'connection')
    const refused = expect(provider.getCoins(address)).rejects.toThrow('not reachable')
    await vi.advanceTimersByTimeAsync(10_000)
    await refused
    socket.destroy()
    await new Promise((resolve) => silent.close(resolve))
    await startServer()
  })
})

describe('watching addresses', () => {
  it('shares one watch per address, which ends with its last listener', async () => {
    await startServer()
    startApp()
    const [deposits, contracts] = [vi.fn(), vi.fn()]
    const stopDeposits = await provider.watchAddresses([address], deposits)
    const stopContracts = await provider.watchAddresses([address], contracts)
    await vi.waitFor(() => expect(subscribed.size).toBe(1), { timeout: 5_000 })
    expect(subscriptions).toBe(1)

    stopDeposits()
    receivePayment()
    await vi.waitFor(() => expect(contracts).toHaveBeenCalledWith([expect.objectContaining({ txid: paymentId })]))
    expect(deposits).not.toHaveBeenCalled()
    expect(subscribed.size).toBe(1)

    stopContracts()
    await vi.waitFor(() => expect(subscribed.size).toBe(0))
  })

  it('begins when the server is back and reports what was paid during a later outage', async () => {
    startApp()
    const listener = vi.fn()
    await provider.watchAddresses([address], listener)
    await startServer()
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(subscribed.size).toBe(1), { timeout: 10_000 })

    await stopServer()
    history = [{ tx_hash: paymentId, height: 0 }]
    await startServer()
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1), { timeout: 10_000 })
  })

  it('leaves nothing behind when it is stopped before it began', async () => {
    await startServer()
    startApp()
    const stop = await provider.watchAddresses([address], vi.fn())
    stop()
    await vi.waitFor(() => expect(subscriptions).toBe(1), { timeout: 5_000 })
    await vi.waitFor(() => expect(subscribed.size).toBe(0))
  })
})
