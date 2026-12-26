import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import Burn from '../../screens/Apps/Assets/Burn'
import Reissue from '../../screens/Apps/Assets/Reissue'
import { WalletContext } from '../../providers/wallet'
import { FlowContext } from '../../providers/flow'
import { mockFlowContextValue, mockWalletContextValue } from './mocks'
import { cardPayment } from './signerPayment'

describe.each([
  ['Burn', Burn],
  ['Reissue', Reissue],
] as const)('%s', (label, Screen) => {
  const setup = (card?: ReturnType<typeof cardPayment>) => {
    const paid = vi.fn()
    const apply = async (request: unknown) => {
      await card?.sign()
      paid(request)
      return 'asset-tx'
    }
    const svcWallet = { assetManager: { burn: apply, reissue: apply } }
    const assetInfo = { assetId: 'token', supply: 100n, metadata: { name: 'Token', ticker: 'TK', decimals: 0 } }
    const wallet = {
      ...mockWalletContextValue,
      ...card?.context,
      svcWallet: svcWallet as never,
      assetBalances: [{ assetId: 'token', amount: 100n }],
    }
    render(
      <FlowContext.Provider value={{ ...mockFlowContextValue, assetInfo }}>
        <WalletContext.Provider value={wallet}>
          <Screen />
        </WalletContext.Provider>
      </FlowContext.Provider>,
    )
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '10' } })
    const confirm = () => {
      fireEvent.click(screen.getByRole('button', { name: label }))
      const warning = screen.queryByText(/The card cannot show it/)
      expect(Boolean(warning)).toBe(Boolean(card))
      fireEvent.click(screen.getAllByRole('button', { name: label })[0])
    }
    return { paid, confirm }
  }

  it('keeps the amount and retries a cancelled request', async () => {
    const card = cardPayment()
    const { paid, confirm } = setup(card)
    confirm()
    await card.cancel()
    expect(paid).not.toHaveBeenCalled()
    expect(await screen.findByRole('spinbutton')).toHaveValue(10)
    confirm()
    await card.approve()
    await waitFor(() => expect(paid).toHaveBeenCalledExactlyOnceWith({ assetId: 'token', amount: 10n }))
  })

  it('continues directly for software wallets', async () => {
    const { paid, confirm } = setup()
    confirm()
    await waitFor(() => expect(paid).toHaveBeenCalledOnce())
  })
})
