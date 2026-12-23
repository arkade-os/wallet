import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import Reset from '../../../screens/Settings/Reset'
import { SwapsContext } from '../../../providers/swaps'
import { WalletContext } from '../../../providers/wallet'

if (!window.PointerEvent) {
  Object.defineProperty(window, 'PointerEvent', {
    writable: true,
    configurable: true,
    value: MouseEvent,
  })
}

const renderReset = (resetWallet: () => Promise<void>) => {
  render(
    <WalletContext.Provider value={{ resetWallet } as any}>
      <Reset />
    </WalletContext.Provider>,
  )
  fireEvent.click(screen.getByRole('checkbox'))
  return screen.getByRole('button', { name: 'Reset wallet' })
}

describe('Reset screen', () => {
  it('shows the failure and keeps the button usable when the reset rejects', async () => {
    const resetWallet = vi.fn().mockRejectedValue(new Error('indexeddb unavailable'))

    const button = renderReset(resetWallet)
    fireEvent.click(button)

    await vi.waitFor(() => expect(screen.getByTestId('error-message')).toBeInTheDocument())
    expect(screen.getByTestId('error-message')).toHaveTextContent('Could not reset the wallet')
    expect(screen.getByTestId('error-message')).not.toHaveTextContent('indexeddb unavailable')
    expect(button).not.toBeDisabled()
  })

  it.each([
    ['starts payments again after a failed reset', new Error('indexeddb unavailable'), 1],
    ['keeps payments paused after a reset until the app reloads', undefined, 0],
  ])('%s', async (_, failure, resumes) => {
    vi.stubGlobal('location', { reload: vi.fn() })
    const resume = vi.fn()
    const resetWallet = vi.fn(async () => {
      expect(resume).not.toHaveBeenCalled()
      if (failure) throw failure
    })
    render(
      <WalletContext.Provider value={{ resetWallet } as any}>
        <SwapsContext.Provider value={{ pauseForBackup: async () => resume } as any}>
          <Reset />
        </SwapsContext.Provider>
      </WalletContext.Provider>,
    )
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Reset wallet' }))
    await vi.waitFor(() =>
      failure ? expect(screen.getByTestId('error-message')).toBeVisible() : expect(location.reload).toHaveBeenCalled(),
    )
    expect(resetWallet).toHaveBeenCalledOnce()
    expect(resume).toHaveBeenCalledTimes(resumes)
    vi.unstubAllGlobals()
  })

  it('shows no failure before a reset is attempted', () => {
    renderReset(vi.fn().mockResolvedValue(undefined))

    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
  })
})
