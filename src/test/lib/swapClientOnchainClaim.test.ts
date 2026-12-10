// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RestExecutorProvider } from '@arkade-os/sdk'

/**
 * The onchain corridor's wiring. The client's built-in L1 claim handles both
 * HTLC shapes (legacy two-leaf and the operator co-signed unified covenant), so
 * the wallet supplies only the chain source: a `claim` here would replace it,
 * and a custom one cannot build the covenant claim.
 */
const captured: { config?: any } = {}
vi.mock('@arkade-os/swap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-os/swap')>()),
  createSwapClient: (config: any) => {
    captured.config = config
    return {}
  },
}))

const { electrum } = vi.hoisted(() => ({ electrum: { name: 'electrum' } }))
vi.mock('../../lib/electrum', () => ({ electrumProvider: () => electrum }))

const { makeSwapClient } = await import('../../lib/swapClient')

const wallet = { identity: {} } as any

beforeEach(() => {
  captured.config = undefined
})

describe('the onchain corridor', () => {
  it('reads L1 through the wallet’s Electrum provider', () => {
    makeSwapClient(wallet, 'regtest')
    expect(captured.config.corridors.onchain.chain).toEqual({ provider: electrum })
  })

  // `null` would refuse the corridor and a callback would replace the built-in
  // claim; either leaves a unified withdrawal's HTLC unclaimed.
  it('leaves the claim to the client and keeps its default fee rate', () => {
    makeSwapClient(wallet, 'regtest')
    const { onchain } = captured.config.corridors
    expect(onchain).not.toHaveProperty('claim')
    expect(onchain).not.toHaveProperty('claimFeeRateSatVb')
  })

  it('hands the L1 claim to the Executor when one is configured', () => {
    makeSwapClient(wallet, 'regtest', 'http://localhost:7280')
    const { executor } = captured.config.corridors.onchain
    expect(executor.provider).toBeInstanceOf(RestExecutorProvider)
    expect(executor.provider.url).toBe('http://localhost:7280')
  })

  it('claims online only without an Executor', () => {
    makeSwapClient(wallet, 'regtest')
    expect(captured.config.corridors.onchain).not.toHaveProperty('executor')
  })
})

describe('the lightning corridor', () => {
  it('gets the wallet’s own decoder', () => {
    makeSwapClient(wallet, 'regtest')
    expect(typeof captured.config.corridors.lightning.decode).toBe('function')
  })

  // Deprecated and ignored (with a warning) since unified receives send no claim packet.
  it('delegates no Lightning claim to the Executor', () => {
    makeSwapClient(wallet, 'regtest', 'http://localhost:7280')
    expect(captured.config.corridors.lightning).not.toHaveProperty('executor')
  })

  it('configures no covclaimd', () => {
    makeSwapClient(wallet, 'regtest')
    expect(captured.config.corridors.lightning).not.toHaveProperty('covclaimd')
  })
})
