import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CashContext } from '../../../providers/cash'
import { ConnectContext } from '../../../providers/connect'
import { FlowContext } from '../../../providers/flow'
import { NavigationContext, Pages } from '../../../providers/navigation'
import WalletScan from '../../../screens/Wallet/Scan'
import { mockConnectContextValue } from '../connect-mocks'
import { mockFlowContextValue, mockNavigationContextValue } from '../mocks'

const code = vi.hoisted(() => ({ text: '' }))
vi.mock('../../../components/Scanner', () => ({
  default: ({ onData }: { onData: (text: string) => void }) => (
    <button type='button' onClick={() => onData(code.text)}>
      a code
    </button>
  ),
}))

const openLink = vi.fn((text: string) => text.startsWith('arkade+walletauth://'))
const replace = vi.fn()
const setSendInfo = vi.fn()

const scan = (text: string) => {
  code.text = text
  render(
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, replace }}>
      <FlowContext.Provider value={{ ...mockFlowContextValue, setSendInfo } as never}>
        <CashContext.Provider value={{ pendingToken: {} } as never}>
          <ConnectContext.Provider value={{ ...mockConnectContextValue, openLink }}>
            <WalletScan />
          </ConnectContext.Provider>
        </CashContext.Provider>
      </FlowContext.Provider>
    </NavigationContext.Provider>,
  )
  fireEvent.click(screen.getByText('a code'))
  expect(openLink.mock.calls).toEqual([[text]])
}

describe('the scanner of the wallet', () => {
  beforeEach(() => void vi.clearAllMocks())

  it('takes a connect link to the connect page and hands it to nobody else', () => {
    scan('arkade+walletauth://key?secret=x')
    expect(replace.mock.calls).toEqual([[Pages.Connect]])
    expect(setSendInfo).not.toHaveBeenCalled()
  })

  it('still sends to everything else', () => {
    scan('bitcoin:bcrt1qexample')
    expect(replace.mock.calls).toEqual([[Pages.SendForm]])
    expect(setSendInfo).toHaveBeenCalledWith(expect.objectContaining({ recipient: 'bitcoin:bcrt1qexample' }))
  })
})
