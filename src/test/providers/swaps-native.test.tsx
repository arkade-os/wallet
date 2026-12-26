import { act, cleanup, render, waitFor } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SwapsContext, SwapsProvider } from '../../providers/swaps'
import { WalletContext } from '../../providers/wallet'
import { OperatorContext } from '../../providers/operator'
import { mockOperatorContextValue, mockWalletContextValue } from '../screens/mocks'
import { createSignerLink } from '../../lib/signers/link'
import type { SignerLink, SignerRecordV1 } from '../../lib/signers/types'
import { fakeCard, fakeDevice, recordOf, secretOf } from '../lib/signers/fakes'

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  start: vi.fn(),
  quote: vi.fn(),
  pending: true,
  dispose: vi.fn(),
  ready: vi.fn(),
  reload: vi.fn(),
  host: false,
  watchMarkets: vi.fn(),
  discoverMarkets: vi.fn(),
  stopMarkets: vi.fn(),
}))
vi.mock('../../lib/nativeBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/nativeBridge')>()),
  isNativeHost: () => mocks.host,
}))
vi.mock('../../lib/swapClient', () => ({
  makeSwapClient: (...args: unknown[]) => {
    mocks.create(...args)
    return {
      ready: mocks.ready(),
      start: mocks.start,
      stop: async () => {},
      quote: mocks.quote,
      swaps: async () => (mocks.pending ? [{ outcome: 'funded' }] : []),
      onUpdate: () => () => {},
      [Symbol.asyncDispose]: mocks.dispose,
    }
  },
  SwapsHeldElsewhere: class extends Error {},
}))
vi.mock('../../lib/swapMarkets', () => ({
  discoverMarkets: mocks.discoverMarkets,
  watchSwapMarkets: mocks.watchMarkets,
}))
vi.mock('../../lib/swapRecords', () => ({ displayAssetOf: (id: string) => id, offerSwaps: async () => [] }))
vi.mock('../../lib/swapRepository', () => ({ saveQuoteSnapshot: vi.fn() }))

let context: React.ContextType<typeof SwapsContext>
function Capture() {
  context = useContext(SwapsContext)
  return null
}
const tree = (svcWallet?: object, signerLink?: SignerLink, signer?: SignerRecordV1) => (
  <OperatorContext.Provider value={mockOperatorContextValue}>
    <WalletContext.Provider
      value={{
        ...mockWalletContextValue,
        dataReady: true,
        svcWallet: svcWallet as never,
        signerLink,
        reloadWallet: mocks.reload,
        wallet: {
          nextRollover: 0,
          signer,
          ...(svcWallet ? { pubkey: signer?.publicKey ?? `02${'11'.repeat(32)}` } : {}),
        },
      }}
    >
      <SwapsProvider>
        <Capture />
      </SwapsProvider>
    </WalletContext.Provider>
  </OperatorContext.Provider>
)
const mount = (hasWallet = true) => render(tree(hasWallet ? { identity: {} } : undefined))
const reopened = { identity: {}, reopened: true }

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true })
  mocks.pending = true
  mocks.host = false
  mocks.watchMarkets.mockReturnValue(mocks.stopMarkets)
  mocks.discoverMarkets.mockResolvedValue([])
  mocks.start.mockResolvedValue(undefined)
  mocks.quote.mockResolvedValue({ id: 'quote' })
  mocks.dispose.mockResolvedValue(undefined)
  mocks.ready.mockResolvedValue(undefined)
  mocks.reload.mockResolvedValue(undefined)
})
afterEach(() => cleanup())

it('builds the shared swap client for a software wallet', async () => {
  mount()
  await waitFor(() => expect(mocks.create).toHaveBeenCalled())
  expect(mocks.create.mock.calls[0].slice(0, 2)).toEqual([{ identity: {} }, 'regtest'])
  expect(mocks.create.mock.calls[0]).toHaveLength(3)
  expect(context.signerClient).toBeUndefined()
})

it('gives the client a separate signing identity and drains it before a backup', async () => {
  mocks.host = true
  const card = fakeCard()
  const device = fakeDevice({ card, pin: false })
  const link = createSignerLink({ driver: device.driver, network: 'regtest' })
  const signer = recordOf(card)
  link.adopt(signer)
  const close = vi.spyOn(link, 'close')
  const wallet = { identity: {} }
  render(tree(wallet, link, signer))
  await waitFor(() => expect(context.signerClient).toBeDefined())
  const [original, , , identity] = mocks.create.mock.calls[0]
  expect(original).toBe(wallet)
  expect(identity).not.toBe(wallet.identity)
  const sign = () => identity.signMessage(secretOf(5), 'ecdsa')
  await expect(link.run('Pay', sign)).rejects.toMatchObject({ kind: 'refused' })
  expect(device.log).toEqual([])
  await expect(link.run('Complete swap', sign, { swaps: true })).resolves.toHaveLength(64)
  await act(() => context.pauseForBackup())
  expect(close).toHaveBeenCalledOnce()
  expect(context.signerClient).toBeUndefined()
})

it('builds the client only when the app returns from the background', async () => {
  window.dispatchEvent(new Event('arkade-native-paused'))
  const left = mount()
  const view = mount()
  left.unmount()
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
  expect(mocks.create).not.toHaveBeenCalled()
  window.dispatchEvent(new Event('arkade-native-resumed'))
  await waitFor(() => expect(mocks.reload).toHaveBeenCalled())
  expect(mocks.create).toHaveBeenCalledOnce()
  view.unmount()
})

it('blocks new payment actions synchronously and waits for disposal before backup can continue', async () => {
  mocks.host = true
  const view = mount()
  await waitFor(() => expect(mocks.reload).toHaveBeenCalled())
  let release!: () => void
  mocks.dispose.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
  )
  let drained = false
  let pause!: Promise<void>
  await act(async () => {
    pause = context.pauseForBackup().then(() => {
      drained = true
    })
  })
  await waitFor(() => expect(mocks.dispose).toHaveBeenCalledTimes(1))
  expect(drained).toBe(false)
  await expect(context.sendRouter({ swapsOptional: true })).rejects.toThrow('while your wallet is backed up')
  expect(mocks.stopMarkets).toHaveBeenCalledTimes(1)
  expect(mocks.start).not.toHaveBeenCalled()
  await act(async () => {
    release()
    await pause
  })
  expect(drained).toBe(true)
  await act(() => context.pauseForBackup())
  view.unmount()
  expect(mocks.dispose).toHaveBeenCalledTimes(1)
  expect(mocks.stopMarkets).toHaveBeenCalledTimes(1)
})

it('starts payments again on the reopened wallet, but only after the backup', async () => {
  mocks.host = true
  const view = mount()
  await waitFor(() => expect(mocks.reload).toHaveBeenCalled())
  const resume = await act(() => context.pauseForBackup())
  await act(async () => view.rerender(tree(reopened)))
  context.runDiscovery()
  expect(mocks.create).toHaveBeenCalledOnce()
  expect(mocks.watchMarkets).toHaveBeenCalledOnce()
  expect(mocks.discoverMarkets).not.toHaveBeenCalled()
  await act(async () => resume())
  expect(mocks.create).toHaveBeenCalledTimes(2)
  expect(mocks.create.mock.lastCall?.[0]).toBe(reopened)
  expect(mocks.watchMarkets).toHaveBeenCalledTimes(2)
  await expect(context.quotePay('bcrt1payee')).resolves.toEqual({ id: 'quote' })
})

it('starts payments again when a client fails to stop for the backup', async () => {
  mocks.host = true
  mount()
  await waitFor(() => expect(mocks.reload).toHaveBeenCalled())
  mocks.dispose.mockRejectedValueOnce(new Error('still busy'))
  await act(() => expect(context.pauseForBackup()).rejects.toThrow('still busy'))
  expect(mocks.create).toHaveBeenCalledTimes(2)
  await expect(context.quotePay('bcrt1payee')).resolves.toEqual({ id: 'quote' })
})

it('waits for the client of a replaced wallet before backup can continue', async () => {
  mocks.host = true
  const view = mount()
  await waitFor(() => expect(mocks.reload).toHaveBeenCalled())
  let release!: () => void
  mocks.dispose.mockReturnValueOnce(new Promise<void>((resolve) => (release = resolve)))
  await act(async () => view.rerender(tree(reopened)))
  let drained = false
  const pause = act(() => context.pauseForBackup()).then(() => (drained = true))
  await waitFor(() => expect(mocks.dispose).toHaveBeenCalledTimes(2))
  expect(drained).toBe(false)
  release()
  await pause
})

it('finishes an action whose client was replaced while it waited', async () => {
  mocks.host = true
  let restored!: () => void
  mocks.ready.mockReturnValueOnce(new Promise<void>((resolve) => (restored = resolve)))
  const view = mount()
  const quote = context.quotePay('bcrt1payee')
  await act(async () => view.rerender(tree(reopened)))
  restored()
  await expect(quote).resolves.toEqual({ id: 'quote' })
})

it('leaves the payments of a browser wallet running', async () => {
  mount()
  await waitFor(() => expect(mocks.reload).toHaveBeenCalled())
  const resume = await context.pauseForBackup()
  await expect(context.quotePay('bcrt1payee')).resolves.toEqual({ id: 'quote' })
  await act(async () => resume())
  expect(mocks.dispose).not.toHaveBeenCalled()
  expect(mocks.create).toHaveBeenCalledOnce()
})

it('can pause for backup when no client was acquired', async () => {
  mocks.host = true
  Object.defineProperty(navigator, 'locks', {
    value: { request: vi.fn(() => new Promise(() => {})) },
    configurable: true,
  })
  mount()
  await act(() => context.pauseForBackup())
  expect(mocks.create).not.toHaveBeenCalled()
  expect(mocks.dispose).not.toHaveBeenCalled()
})

it('starts disposal immediately but waits for pending restoration before backup completes', async () => {
  mocks.host = true
  let finishRestore!: () => void
  mocks.ready.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishRestore = resolve
    }),
  )
  mount()
  await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1))
  const waiting = expect(context.quotePay('bcrt1payee')).rejects.toThrow('while your wallet is backed up')
  let pause!: Promise<void>
  let drained = false
  await act(async () => {
    pause = context.pauseForBackup().then(() => {
      drained = true
    })
  })
  await waitFor(() => expect(mocks.dispose).toHaveBeenCalledTimes(1))
  expect(drained).toBe(false)
  await act(async () => {
    finishRestore()
    await pause
  })
  await waiting
  expect(mocks.quote).not.toHaveBeenCalled()
  expect(mocks.dispose).toHaveBeenCalledTimes(1)
  expect(mocks.start).not.toHaveBeenCalled()
})

it('keeps a fresh native app profile empty until a wallet is created or restored', () => {
  mocks.host = true
  mount(false)
  context.runDiscovery(false)
  expect(mocks.watchMarkets).not.toHaveBeenCalled()
  expect(mocks.discoverMarkets).not.toHaveBeenCalled()
  expect(mocks.create).not.toHaveBeenCalled()
})

it('preserves discovery on the browser welcome screen', () => {
  mount(false)
  expect(mocks.watchMarkets).toHaveBeenCalledTimes(1)
})
