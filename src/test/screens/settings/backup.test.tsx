import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Backup from '../../../screens/Settings/Backup'
import { ConfigContext } from '../../../providers/config'
import { WalletContext } from '../../../providers/wallet'
import { getMnemonic } from '../../../lib/mnemonic'
import { MNEMONIC_STORAGE_KEY } from '../../../lib/storageKeys'
import { copyToClipboard } from '../../../lib/clipboard'
import { defaultPassword } from '../../../lib/constants'
import { ToastProvider } from '../../../components/Toast'
import { mockConfigContextValue, mockWalletContextValue } from '../mocks'
import { fakeRecord } from '../../components/signers/fakeLink'

const staleWords = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

// Decrypting is not what is under test, and PBKDF2 is slow enough in jsdom to race the assertions.
vi.mock('../../../lib/mnemonic', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/mnemonic')>()),
  getMnemonic: vi.fn(() => Promise.resolve(staleWords)),
}))
vi.mock('../../../lib/clipboard', () => ({ copyToClipboard: vi.fn() }))

const renderBackup = (wallet: Record<string, unknown>) =>
  render(
    <ToastProvider>
      <ConfigContext.Provider value={mockConfigContextValue as any}>
        <WalletContext.Provider
          value={{ ...mockWalletContextValue, wallet: { ...mockWalletContextValue.wallet, ...wallet } } as any}
        >
          <Backup />
        </WalletContext.Provider>
      </ConfigContext.Provider>
    </ToastProvider>,
  )

describe('Backup screen — recovery words', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    localStorage.setItem(MNEMONIC_STORAGE_KEY, 'stale-encrypted-words')
  })

  it('never reads stored words as a PRF wallet’s recovery phrase', async () => {
    renderBackup({ passkeyPrf: true, passkeyId: 'ab' })
    fireEvent.click(screen.getByRole('button', { name: 'View recovery phrase' }))

    expect(await screen.findByText('Unlock with your passkey')).toBeInTheDocument()
    expect(getMnemonic).not.toHaveBeenCalled()
    expect(screen.queryByText(staleWords)).toBeNull()
  })

  it('keeps encrypted export for a hardware wallet without reading or offering software secrets', () => {
    vi.stubGlobal('__ARKADE_NATIVE__', { version: 1 })
    try {
      renderBackup({ signer: fakeRecord })
      expect(screen.getByText(/Your recovery words restore this wallet/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Export encrypted wallet backup' })).toBeInTheDocument()
      expect(screen.queryByTestId('private-key')).toBeNull()
      expect(screen.queryByTestId('toggle-backup')).toBeNull()
      expect(getMnemonic).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('still reads them for an ordinary mnemonic wallet', async () => {
    renderBackup({})

    await waitFor(() => expect(getMnemonic).toHaveBeenCalledWith(defaultPassword))
  })
})

describe('Backup screen — copying the recovery phrase', () => {
  it.each([
    [true, 'Copied to clipboard'],
    [false, 'Failed to copy'],
  ])('marks it as sensitive and tells the truth when the write returns %s', async (copied, message) => {
    localStorage.setItem(MNEMONIC_STORAGE_KEY, 'encrypted-words')
    vi.mocked(copyToClipboard).mockReset().mockResolvedValue(copied)
    renderBackup({})
    await waitFor(() => expect(getMnemonic).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'View recovery phrase' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Copy to clipboard' }))

    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(staleWords, true)
  })
})
