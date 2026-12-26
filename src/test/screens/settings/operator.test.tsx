import { expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import Operator from '../../../screens/Settings/Operator'
import { BackupContext } from '../../../providers/backup'
import { ConfigContext } from '../../../providers/config'
import { OperatorContext } from '../../../providers/operator'
import { SwapsContext } from '../../../providers/swaps'
import { WalletContext } from '../../../providers/wallet'
import { mockConfigContextValue, mockOperatorContextValue, mockWalletContextValue } from '../mocks'

const next = 'https://next-operator.example'
vi.mock('../../../lib/operator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/operator')>()),
  getOperatorInfo: async (url: string) => ({ ...mockOperatorContextValue.operatorInfo, url }),
}))

it.each([
  ['starts payments again when the reset fails', new Error('indexeddb unavailable'), undefined],
  ['keeps payments paused until the app reloads on the new operator', undefined, undefined],
  ['reloads a native app also when the settings backup fails', undefined, new Error('Publish timeout')],
])('%s', async (_, failure, backupFailure) => {
  vi.stubGlobal('__ARKADE_NATIVE__', { version: 1 })
  vi.stubGlobal('location', { reload: vi.fn() })
  const steps: string[] = []
  const updateConfig = vi.fn()
  render(
    <ConfigContext.Provider value={{ ...mockConfigContextValue, updateConfig } as any}>
      <OperatorContext.Provider value={mockOperatorContextValue}>
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            svcWallet: {} as never,
            resetWallet: async () => {
              steps.push('reset')
              if (failure) throw failure
            },
          }}
        >
          <SwapsContext.Provider
            value={
              {
                pauseForBackup: async () => {
                  steps.push('pause payments')
                  return () => steps.push('resume payments')
                },
              } as any
            }
          >
            <BackupContext.Provider
              value={
                {
                  backupConfig: async () => {
                    if (backupFailure) throw backupFailure
                  },
                } as any
              }
            >
              <Operator />
            </BackupContext.Provider>
          </SwapsContext.Provider>
        </WalletContext.Provider>
      </OperatorContext.Provider>
    </ConfigContext.Provider>,
  )
  fireEvent.change(screen.getByRole('textbox'), { target: { value: next } })
  const connect = screen.getByRole('button', { name: 'Connect to operator' })
  await waitFor(() => expect(connect).toBeEnabled())
  fireEvent.click(connect)

  if (failure) {
    await waitFor(() => expect(steps).toEqual(['pause payments', 'reset', 'resume payments']))
    expect(updateConfig).not.toHaveBeenCalled()
  } else {
    await waitFor(() => expect(location.reload).toHaveBeenCalled())
    expect(steps).toEqual(['pause payments', 'reset'])
    expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({ operatorUrl: next }))
  }
  vi.unstubAllGlobals()
})
