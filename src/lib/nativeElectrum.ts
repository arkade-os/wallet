import { ElectrumOnchainProvider, type ExplorerTransaction, type Network } from '@arkade-os/sdk'
import { ElectrumWS } from 'ws-electrumx-client'
import { sleep } from './sleep'

const CONNECT_LIMIT_MS = 10_000
const RETRY_MS = 5_000

/**
 * `ElectrumWS` lets a call wait without limit for a connection and gives up for good when an attempt fails, which only
 * a reload ends. An app stays open for days: here such a call fails, and the connection is tried until it works.
 */
class NativeElectrumWS extends ElectrumWS {
  private connection!: Promise<void>
  private arrived!: () => void
  private failed!: () => void

  constructor(url: string) {
    super(url)
    this.awaitConnection()
    this.on('connected', () => this.arrived())
    this.on('close', () => {
      this.failed()
      // After a connection that had worked, the library itself makes the next attempt.
      if (this.isConnected()) return this.awaitConnection()
      setTimeout(() => {
        this.awaitConnection()
        this['connect']()
      }, RETRY_MS)
    })
  }

  override async request<T = unknown>(...args: Parameters<ElectrumWS['request']>): Promise<T> {
    if (!this.isConnected()) await this.connection
    return super.request<T>(...args)
  }

  override async subscribe(...args: Parameters<ElectrumWS['subscribe']>): Promise<void> {
    if (!this.isConnected()) await this.connection
    return super.subscribe(...args)
  }

  private awaitConnection(): void {
    this.connection = new Promise((resolve, reject) => {
      this.arrived = resolve
      this.failed = () => reject(new Error('The Electrum server is not reachable'))
      setTimeout(this.failed, CONNECT_LIMIT_MS)
    })
    this.connection.catch(() => undefined)
  }
}

type Listener = (txs: ExplorerTransaction[]) => void
type Watch = { listeners: Set<Listener>; stop?: () => void }

/**
 * `ElectrumWS` keeps one callback per script: a second watch of an address silences the first, and stopping either ends
 * both. The SDK watches an address more than once, so here everybody shares one watch, which starts in the background.
 */
export class NativeElectrumProvider extends ElectrumOnchainProvider {
  private watches = new Map<string, Watch>()

  constructor(url: string, network: Network) {
    super(new NativeElectrumWS(url), network)
  }

  override async watchAddresses(addresses: string[], listener: Listener): Promise<() => void> {
    for (const address of addresses) {
      const watch = this.watches.get(address)
      if (watch) watch.listeners.add(listener)
      else void this.startWatch(address, new Set([listener]))
    }
    return () => {
      for (const address of addresses) {
        const watch = this.watches.get(address)
        watch?.listeners.delete(listener)
        if (watch?.stop) this.stopUnused(address, watch)
      }
    }
  }

  private async startWatch(address: string, listeners: Set<Listener>): Promise<void> {
    const watch: Watch = { listeners }
    this.watches.set(address, watch)
    for (let attempt = 0; listeners.size && !watch.stop; attempt++) {
      try {
        watch.stop = await super.watchAddresses([address], (txs) => listeners.forEach((listener) => listener(txs)))
      } catch (error) {
        // The service worker bundles this file too: `consoleError` would bring all translations along.
        if (!attempt) console.error('Unable to watch an address yet:', error)
        await sleep(RETRY_MS)
      }
    }
    this.stopUnused(address, watch)
  }

  private stopUnused(address: string, watch: Watch): void {
    if (watch.listeners.size) return
    watch.stop?.()
    this.watches.delete(address)
  }
}
