import { ArkNote } from '@arkade-os/sdk'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsOptions, type Wallet } from '../../lib/types'
import { translations } from '../../lib/i18n'
import { FlowContext } from '../../providers/flow'
import { NudgeContext, NudgeProvider } from '../../providers/nudge'
import { NavigationContext, Pages } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'
import { OptionsContext, OptionsProvider } from '../../providers/options'
import { WalletContext, type WalletContextProps } from '../../providers/wallet'
import Init from '../../screens/Init/Init'
import Settings from '../../screens/Settings/Index'
import Operator from '../../screens/Settings/Operator'
import UpsellsSection from '../../screens/Wallet/UpsellsSection'
import { fakeLink, fakeRecord } from '../components/signers/fakeLink'
import { fakeDevice, recordOf } from '../lib/signers/fakes'
import {
  mockFlowContextValue,
  mockNavigationContextValue,
  mockOperatorContextValue,
  mockOptionsContextValue,
  mockWalletContextValue,
} from './mocks'

const drivers = vi.hoisted(() => [] as unknown[])
vi.mock('../../lib/signers/drivers', async (original) => ({
  ...(await original<typeof import('../../lib/signers/drivers')>()),
  signerDrivers: drivers,
}))

const tr = translations.en
const cardWallet = { ...mockWalletContextValue.wallet, signer: fakeRecord }

afterEach(() => {
  vi.unstubAllGlobals()
  drivers.length = 0
})

describe('Hardware wallet onboarding', () => {
  const init = (network: string, value: Partial<WalletContextProps> = {}) => (
    <OperatorContext.Provider
      value={{ ...mockOperatorContextValue, operatorInfo: { ...mockOperatorContextValue.operatorInfo, network } }}
    >
      <WalletContext.Provider value={{ ...mockWalletContextValue, ...value }}>
        <Init />
      </WalletContext.Provider>
    </OperatorContext.Provider>
  )

  it('only offers a compatible driver on a native host and rechecks the network', async () => {
    const device = fakeDevice()
    const transports = vi.spyOn(device.driver, 'transports')
    drivers.push(device.driver)
    const view = render(init('regtest'))
    expect(transports).not.toHaveBeenCalled()
    expect(screen.queryByText(tr.signer.connect)).toBeNull()
    vi.stubGlobal('__ARKADE_NATIVE__', { version: 1 })
    view.rerender(init('regtest'))
    expect(await screen.findByText(tr.signer.connect)).toBeInTheDocument()
    expect(device.log).toEqual([])
    view.rerender(init('bitcoin'))
    expect(screen.queryByText(tr.signer.connect)).toBeNull()
    expect(transports).toHaveBeenCalledOnce()
  })

  it('checks a card before handing its record and link to the wallet, then opens Home', async () => {
    vi.stubGlobal('__ARKADE_NATIVE__', { version: 1 })
    const device = fakeDevice()
    drivers.push(device.driver)
    const initWallet = vi.fn<WalletContextProps['initWallet']>().mockResolvedValue(undefined)
    const navigate = vi.fn()
    const page = (wallet: Wallet = mockWalletContextValue.wallet) => (
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        {init('regtest', { initWallet, wallet })}
      </NavigationContext.Provider>
    )
    const view = render(page())
    fireEvent.click(await screen.findByText(tr.signer.connect))
    fireEvent.click(await screen.findByText(tr.signer.existing))
    const field = await screen.findByLabelText(/^Your PIN/)
    expect(initWallet).not.toHaveBeenCalled()
    fireEvent.change(field, { target: { value: device.card!.pin } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    const signer = recordOf(device.card!)
    await waitFor(() =>
      expect(initWallet).toHaveBeenCalledExactlyOnceWith({
        signer,
        link: expect.objectContaining({ driver: device.driver }),
        restoring: true,
      }),
    )
    expect(device.jobs).toHaveLength(2)
    view.rerender(page({ ...cardWallet, signer, pubkey: signer.publicKey }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(Pages.Wallet))
  })
})

describe('Hardware wallet settings', () => {
  const settings = (option: SettingsOptions) => (
    <WalletContext.Provider value={{ ...mockWalletContextValue, wallet: cardWallet, signerLink: fakeLink() }}>
      <OptionsContext.Provider value={{ ...mockOptionsContextValue, option }}>
        <Settings />
      </OptionsContext.Provider>
    </WalletContext.Provider>
  )

  it('opens the paired device from Security, keeps Notes and removes key-dependent rows', async () => {
    render(
      <WalletContext.Provider value={{ ...mockWalletContextValue, wallet: cardWallet, signerLink: fakeLink() }}>
        <OptionsProvider>
          <Settings />
        </OptionsProvider>
      </WalletContext.Provider>,
    )
    expect(screen.getByText(tr.settings.notes)).toBeInTheDocument()
    expect(screen.queryByText(tr.settings.cash)).toBeNull()
    expect(screen.queryByText(tr.settings.lock)).toBeNull()
    fireEvent.click(screen.getByText(tr.signer.hardwareWallet))
    expect(await screen.findByText(fakeRecord.publicKey)).toBeInTheDocument()
    expect(screen.getByText(tr.signer.check)).toBeInTheDocument()
  })

  it('keeps coin control but omits password and Lightning address from Advanced', () => {
    render(settings(SettingsOptions.Advanced))
    expect(screen.getByText(tr.settings.vtxos)).toBeInTheDocument()
    expect(screen.queryByText(tr.settings.changePassword)).toBeNull()
    expect(screen.queryByText(tr.settings.lightningAddress)).toBeNull()
  })

  it('passes an Ark note to redemption without asking for the card', () => {
    const note = new ArkNote(crypto.getRandomValues(new Uint8Array(32)), 1000).toString()
    const setNoteInfo = vi.fn()
    const navigate = vi.fn()
    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <FlowContext.Provider value={{ ...mockFlowContextValue, setNoteInfo }}>
          {settings(SettingsOptions.Notes)}
        </FlowContext.Provider>
      </NavigationContext.Provider>,
    )
    fireEvent.change(screen.getByLabelText('Ark note'), { target: { value: note } })
    expect(setNoteInfo).toHaveBeenCalledExactlyOnceWith({ note, satoshis: 1000 })
    expect(navigate).toHaveBeenCalledExactlyOnceWith(Pages.NotesRedeem)
  })

  it('omits the password reminder even with a large balance', () => {
    render(
      <WalletContext.Provider value={{ ...mockWalletContextValue, wallet: cardWallet, balance: 200_000 }}>
        <NudgeProvider>
          <NudgeContext.Consumer>
            {({ nudge, nudgeCheckComplete }) => nudgeCheckComplete && !nudge && 'No reminder'}
          </NudgeContext.Consumer>
        </NudgeProvider>
      </WalletContext.Provider>,
    )
    expect(screen.getByText('No reminder')).toBeInTheDocument()
  })

  it('warns about local payment recovery data before either way of resetting', () => {
    const view = render(settings(SettingsOptions.Reset))
    expect(screen.getByText(tr.settings.unfinishedPayments)).toBeInTheDocument()
    view.rerender(
      <OperatorContext.Provider value={mockOperatorContextValue}>
        <WalletContext.Provider value={{ ...mockWalletContextValue, wallet: cardWallet, svcWallet: {} as never }}>
          <Operator />
        </WalletContext.Provider>
      </OperatorContext.Provider>,
    )
    expect(screen.getByText(tr.settings.unfinishedPayments)).toBeInTheDocument()
  })

  it.each([SettingsOptions.Lock, SettingsOptions.Password, SettingsOptions.Lnurl, SettingsOptions.Cash])(
    'does not mount an unsupported settings page through a stale shortcut to %s',
    (option) => {
      render(settings(option))
      expect(screen.getByTestId('header-title-settings')).toBeInTheDocument()
    },
  )

  it('only offers DFX when the device can sign logins', () => {
    const home = (signer = fakeRecord) => (
      <WalletContext.Provider value={{ ...mockWalletContextValue, wallet: { ...cardWallet, signer } }}>
        <UpsellsSection />
      </WalletContext.Provider>
    )
    const view = render(home({ ...fakeRecord, capabilities: ['tapscript', 'ownership-proof'] }))
    expect(screen.queryByTestId('upsell-buy-sell')).toBeNull()
    view.rerender(home())
    expect(screen.getByTestId('upsell-buy-sell')).toBeInTheDocument()
  })
})
