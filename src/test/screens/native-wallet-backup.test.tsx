import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { WalletContext } from '../../providers/wallet'
import { SwapsContext } from '../../providers/swaps'
import NativeWalletBackup from '../../components/NativeWalletBackup'
import type { Wallet } from '../../lib/types'
import { mockWalletContextValue } from './mocks'

const mocks = vi.hoisted(() => ({ steps: [] as string[], pause: vi.fn(), save: vi.fn(), ended: vi.fn() }))
vi.mock('../../lib/nativeStateBackup', () => ({ exportNativeStateBackup: mocks.save }))
vi.mock('../../components/NativeStateBackup', () => ({
  default: ({ exportState }: { exportState: (password: string) => Promise<void> }) => (
    <button
      onClick={() =>
        exportState('backup password').then(
          () => mocks.ended('saved'),
          (error) => mocks.ended(error.message),
        )
      }
    >
      Export fixture
    </button>
  ),
}))

const suspendWallet = async <T,>(action: () => Promise<T>) => {
  mocks.steps.push('close wallet')
  try {
    return await action()
  } finally {
    mocks.steps.push('open wallet')
  }
}

function exportWallet(unlock: Partial<Wallet> = {}) {
  render(
    <WalletContext.Provider
      value={{ ...mockWalletContextValue, wallet: { nextRollover: 0, ...unlock }, suspendWallet }}
    >
      <SwapsContext.Provider value={{ pauseForBackup: mocks.pause } as never}>
        <NativeWalletBackup />
      </SwapsContext.Provider>
    </WalletContext.Provider>,
  )
  fireEvent.click(screen.getByText('Export fixture'))
}
beforeEach(() => {
  vi.clearAllMocks()
  mocks.steps = []
  mocks.pause.mockImplementation(async () => {
    mocks.steps.push('pause payments')
    return () => mocks.steps.push('resume payments')
  })
})

it.each(['saved', 'USER_CANCELLED', 'WRITE_FAILED'])(
  'saves while payments and the wallet are stopped and brings both back (%s)',
  async (result) => {
    mocks.save.mockImplementation(async () => {
      mocks.steps.push('save')
      if (result !== 'saved') throw new Error(result)
    })
    exportWallet()
    await waitFor(() => expect(mocks.ended).toHaveBeenCalledWith(result))
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith('backup password')
    expect(mocks.steps).toEqual(['pause payments', 'close wallet', 'save', 'open wallet', 'resume payments'])
  },
)

it.each([{ lockedByBiometrics: true }, { passkeyPrf: true }])('leaves a wallet with %j untouched', async (unlock) => {
  exportWallet(unlock)
  await waitFor(() =>
    expect(mocks.ended).toHaveBeenCalledWith('Switch to a wallet password before creating this backup.'),
  )
  expect(mocks.steps).toEqual([])
  expect(mocks.save).not.toHaveBeenCalled()
})

it('neither closes the wallet nor saves while a payment does not stop', async () => {
  mocks.pause.mockRejectedValueOnce(new Error('Unable to stop an in-flight payment'))
  exportWallet()
  await waitFor(() => expect(mocks.ended).toHaveBeenCalledWith('Unable to stop an in-flight payment'))
  expect(mocks.steps).toEqual([])
  expect(mocks.save).not.toHaveBeenCalled()
})
