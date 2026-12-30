import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import Contacts from '../../../screens/Settings/Contacts'
import * as inbox from '../../../screens/Settings/ContactRequests'
import * as requests from '../../../lib/contactRequests'
import * as owner from '../../../lib/contactOwner'
import { markLnurlReceiverConfirmed } from '../../../lib/lnurlSends'
import { LNURL_ARKADE_RAIL } from '../../../lib/sendRouter'
import { LNURL_SENDS_STORAGE_KEY } from '../../../lib/storageKeys'
import { nostrRelayUrls } from '../../../lib/nostr'
import { generateSecretKey } from 'nostr-tools/pure'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { FlowContext, emptySendInfo } from '../../../providers/flow'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { WalletContext } from '../../../providers/wallet'
import { BackupContext } from '../../../providers/backup'
import {
  REQUEST_KEY_PREFIX,
  readContacts,
  recordSentRecent,
  saveContact,
  saveRecentAsContact,
  type Contact,
} from '../../../lib/contacts'
import type { Tx } from '../../../lib/types'
import {
  mockConfigContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockNavigationContextValue,
  mockOptionsContextValue,
  mockWalletContextValue,
  mockBackupContextValue,
} from '../mocks'

vi.mock('../../../components/SheetModal', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children?: React.ReactNode }) =>
    isOpen ? <div data-testid='sheet-modal'>{children}</div> : null,
}))

const alice = 'alice@pay.example'
const coffee = 'bcrt1pj7fdvrpdsn0cl6722tmcvwcw4yqpe46020g43nhgzl90qq4aqjrs33du9f'

const renderPage = ({
  svcWallet,
  txs = [],
  setSendInfo = vi.fn(),
  navigate = vi.fn(),
  backupContacts = mockBackupContextValue.backupContacts,
}: {
  svcWallet?: { identity: object }
  txs?: Tx[]
  setSendInfo?: (info: unknown) => void
  navigate?: (page: Pages) => void
  backupContacts?: (contacts: Contact[]) => Promise<void>
} = {}) =>
  render(
    <BackupContext.Provider value={{ ...mockBackupContextValue, backupContacts }}>
      <OptionsContext.Provider value={{ ...mockOptionsContextValue, setOption: vi.fn() } as any}>
        <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
          <ConfigContext.Provider value={mockConfigContextValue}>
            <FiatContext.Provider value={mockFiatContextValue}>
              <FlowContext.Provider value={{ ...mockFlowContextValue, setSendInfo }}>
                <WalletContext.Provider value={{ ...mockWalletContextValue, svcWallet, txs } as any}>
                  <Contacts />
                </WalletContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </NavigationContext.Provider>
      </OptionsContext.Provider>
    </BackupContext.Provider>,
  )

describe('Contacts', () => {
  beforeEach(() => localStorage.clear())

  it('opens a first request only after the sender opts in and their Lightning address verifies', async () => {
    const receiver = requests.createContactSession(generateSecretKey(), 'regtest')
    const sender = requests.createContactSession(generateSecretKey(), 'regtest')
    const handle = 'bob@pay.example'
    const own = { key: receiver.pubkey, address: 'ark' }
    const event = sender.encode(alice, { address: handle, key: receiver.pubkey }, 150, 'Coffee')
    onTestFinished(() => {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    })
    vi.spyOn(inbox, 'useRequestIdentity').mockReturnValue({ session: receiver, own })
    vi.spyOn(owner, 'ownedInboxes').mockResolvedValue([{ address: handle, status: 'on', toggle: vi.fn() }])
    vi.spyOn(requests, 'listenForRequests').mockImplementation((session, address, contacts, receive, _issue, to) => {
      const request = session.decode(event, address, contacts, to)
      if (request) receive(request)
      return vi.fn()
    })
    const http = vi.fn(async (url: string) => {
      const from = url.endsWith('/alice')
      return Response.json({
        tag: 'payRequest',
        callback: url + '/callback',
        metadata: JSON.stringify([['text/identifier', from ? alice : handle]]),
        contactRequests: {
          version: 1,
          network: 'regtest',
          pubkey: from ? sender.pubkey : receiver.pubkey,
          relays: nostrRelayUrls,
        },
      })
    })
    vi.stubGlobal('fetch', http)
    const setSendInfo = vi.fn()
    renderPage({ setSendInfo, svcWallet: { identity: {} } })
    const accept = await screen.findByText('Verify and save contact')
    expect(screen.queryByText('Coffee')).not.toBeInTheDocument()
    expect(screen.queryByText('Review')).not.toBeInTheDocument()
    expect(http).not.toHaveBeenCalled()
    fireEvent.click(accept)
    expect(await screen.findByText('Coffee')).toBeVisible()
    expect(http).toHaveBeenCalledTimes(2)
    expect(readContacts()[0]).toMatchObject({ address: alice, requestKey: sender.pubkey })
    expect(setSendInfo).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Review'))
    expect(setSendInfo).toHaveBeenCalledWith(expect.objectContaining({ recipient: alice, satoshis: 150 }))

    const request = setSendInfo.mock.calls[0][0].contactRequest
    const key = 'contacts.requests.v1.' + receiver.pubkey
    const sent = {
      txid: 'funding',
      target: alice,
      railId: LNURL_ARKADE_RAIL,
      amountSat: 150,
      feeSat: 0,
      createdAt: 123,
    }
    localStorage.setItem(
      key,
      JSON.stringify({ [request.id]: { state: 'submitted', expires: request.created + 604800, txid: sent.txid } }),
    )
    localStorage.setItem(
      LNURL_SENDS_STORAGE_KEY,
      JSON.stringify([sent, { ...sent, txid: 'other', receiverConfirmed: true }]),
    )
    fireEvent(window, new StorageEvent('storage', { key }))
    expect(screen.getByText(/Payment unconfirmed/)).toBeVisible()
    expect(screen.queryByText('Review')).not.toBeInTheDocument()
    act(() => markLnurlReceiverConfirmed(sent.txid, true))
    expect(screen.getByText('Paid')).toBeVisible()
  })

  it.each([
    [requests.blockedPrefix, undefined],
    ['contacts.requests.v1.', undefined],
    [requests.blockedPrefix, new requests.RequestUnavailableError()],
    ['contacts.requests.v1.', new requests.RequestHistoryError()],
  ] as const)(
    'withholds first request actions while %s is unreadable and preserves any earlier decline error (%s)',
    async (prefix, failure) => {
      const session = requests.createContactSession(generateSecretKey(), 'regtest')
      const own = { key: session.pubkey, address: 'ark' }
      const handle = 'bob@pay.example'
      const from = { key: 'ab'.repeat(32), address: alice }
      onTestFinished(() => {
        vi.restoreAllMocks()
      })
      vi.spyOn(requests, 'listenForRequests').mockImplementation((_, __, ___, receive, issue) => {
        if (failure) issue('offline')
        receive({
          id: 'one',
          from,
          to: { ...own, address: handle },
          amount: 150,
          note: '',
          created: Math.floor(Date.now() / 1000),
        })
        return vi.fn()
      })
      render(<inbox.ContactInbox identity={{ session, own }} contacts={[]} handle={handle} onLinked={vi.fn()} />)
      expect(screen.getByText('Verify and save contact')).toBeVisible()
      if (failure) {
        vi.spyOn(requests, 'declineRequest').mockRejectedValueOnce(failure)
        fireEvent.click(screen.getByText('Decline'))
        expect(await screen.findByTestId('error-message')).toBeVisible()
      }
      const get = Storage.prototype.getItem
      const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
        if (key.startsWith(prefix)) throw new Error('Unavailable')
        return get.call(this, key)
      })
      fireEvent(window, new StorageEvent('storage'))
      expect(screen.getByText(/Request history is unavailable/)).toBeVisible()
      if (failure) expect(screen.getByText('Inbox offline · Retry')).toBeVisible()
      if (failure instanceof requests.RequestUnavailableError)
        expect(screen.getByText(/Request unavailable or changed/)).toBeVisible()
      expect(screen.queryByText('Verify and save contact')).not.toBeInTheDocument()
      expect(screen.queryByText('Block sender')).not.toBeInTheDocument()
      expect(screen.queryByText('Decline')).not.toBeInTheDocument()
      read.mockRestore()
      fireEvent(window, new StorageEvent('storage'))
      expect(screen.getByText('Verify and save contact')).toBeVisible()
      if (!(failure instanceof requests.RequestHistoryError))
        expect(screen.queryByText(/Request history is unavailable/)).not.toBeInTheDocument()
    },
  )

  it('removes requests and stops listening when another tab disables the last linked contact', async ({
    onTestFinished,
  }) => {
    const session = requests.createContactSession(generateSecretKey(), 'regtest')
    const own = { key: session.pubkey, address: 'mine' }
    const from = { key: 'ab'.repeat(32), address: alice }
    const stop = vi.fn()
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    vi.spyOn(inbox, 'useRequestIdentity').mockReturnValue({ session, own })
    vi.spyOn(requests, 'peerFor').mockImplementation((c) => (c.requestKey === from.key ? from : undefined))
    vi.spyOn(requests, 'listenForRequests').mockImplementation((_, __, ___, receive) => {
      receive({ id: 'one', from, to: own, amount: 150, note: 'Coffee', created: Math.floor(Date.now() / 1000) })
      return stop
    })
    await saveContact(alice, 'Alice', undefined, from.key)
    renderPage()
    expect(screen.getByText('Coffee')).toBeInTheDocument()
    const key = 'contacts.requests.v1.' + session.pubkey
    localStorage.setItem(key, '{')
    fireEvent(window, new StorageEvent('storage', { key }))
    expect(screen.getByText(/Request history is unavailable/)).toBeInTheDocument()
    expect(screen.queryByText(/Payment unconfirmed/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Review' })).not.toBeInTheDocument()
    localStorage.removeItem(key)
    fireEvent(window, new StorageEvent('storage', { key }))
    expect(screen.getByRole('button', { name: 'Review' })).toBeInTheDocument()
    await saveContact(alice, 'Alice', alice, null)
    fireEvent(window, new StorageEvent('storage', { key: REQUEST_KEY_PREFIX + alice }))
    expect(screen.queryByText('Coffee')).not.toBeInTheDocument()
    expect(stop).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Alice' })).toBeInTheDocument()
  })

  it('keeps Retry after declines until a reload recovers requests omitted by the cap', async ({ onTestFinished }) => {
    const session = requests.createContactSession(generateSecretKey(), 'regtest')
    const own = { key: session.pubkey, address: 'mine' }
    const from = { key: 'ab'.repeat(32), address: alice }
    const declined = new Set<string>()
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    vi.spyOn(inbox, 'useRequestIdentity').mockReturnValue({ session, own })
    vi.spyOn(requests, 'peerFor').mockReturnValue(from)
    vi.spyOn(requests, 'decision').mockImplementation((r) => (declined.has(r.id) ? 'declined' : undefined))
    vi.spyOn(requests, 'declineRequest').mockImplementation(async (r) => {
      declined.add(r.id)
    })
    vi.spyOn(requests, 'listenForRequests').mockImplementation((_, __, ___, receive) => {
      const start = Math.floor(Date.now() / 1000)
      for (let i = 0; i < 202; i++) {
        receive({ id: String(i), from, to: own, amount: 150, note: 'Item ' + i, created: start - i })
      }
      return vi.fn()
    })
    await saveContact(alice, 'Alice', undefined, from.key)
    renderPage()
    expect(screen.queryByText('Item 201')).not.toBeInTheDocument()
    for (let i = 0; i < 2; i++) {
      fireEvent.click(screen.getAllByText('Decline')[0])
      await waitFor(() => expect(screen.queryByText('Item ' + i)).not.toBeInTheDocument())
    }
    fireEvent.click(screen.getByText('History incomplete · Retry'))
    expect(screen.getByText('Item 201')).toBeInTheDocument()
    expect(screen.queryByText('History incomplete · Retry')).not.toBeInTheDocument()
  })

  it('adds a contact in a modal, opens its details, then sends to it', async () => {
    const setSendInfo = vi.fn()
    const navigate = vi.fn()
    renderPage({ setSendInfo, navigate })

    expect(screen.getByText('No contacts yet')).toBeInTheDocument()
    expect(screen.queryByLabelText('Address')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'New contact' }))
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: alice } })
    fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'Alice' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }))

    expect(await screen.findByRole('heading', { name: 'Alice' })).toBeInTheDocument()
    expect(screen.getByText('Recent payments')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send to Alice' }))
    expect(setSendInfo).toHaveBeenCalledWith({ ...emptySendInfo, recipient: alice })
    expect(navigate).toHaveBeenCalledWith(Pages.SendForm)
  })

  it('edits and deletes a contact from its detail view, and rejects an invalid address', async () => {
    await saveContact(alice, 'Alice')
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Alice' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
    fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'New name' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }))
    expect(await screen.findByRole('heading', { name: 'New name' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete contact' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }))
    expect(await screen.findByText('No contacts yet')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'New contact' }))
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }))
    await waitFor(() => expect(screen.getByText('Enter a valid address')).toBeInTheDocument())
  })

  it.each(['save', 'failure', 'delete'])('keeps a newer draft intact after a delayed %s', async (action) => {
    await saveContact(alice, 'Alice')
    await saveContact(coffee, 'Bob')
    let release!: () => void
    const pending = new Promise<void>((resolve) => (release = resolve))
    const request = async (_: string, run: () => boolean) => {
      await pending
      if (action === 'failure') throw new Error('Storage unavailable')
      return run()
    }
    vi.stubGlobal('navigator', { locks: { request } })
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    const backupContacts = vi.fn(async () => {})
    renderPage({ backupContacts })
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
    const typeName = (value: string) =>
      fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value } })
    click('Alice')
    if (action === 'delete') {
      click('Delete contact')
      click('Confirm delete')
    } else {
      click('Edit contact')
      typeName('Alex')
      click('Save contact')
      click('Cancel')
    }
    click('Contacts')
    click('Bob')
    click('Edit contact')
    typeName('Robert')
    await act(async () => release())
    expect(screen.getByLabelText('Name (optional)')).toHaveValue('Robert')
    expect(screen.getByLabelText('Address')).toHaveValue(coffee)
    expect(screen.getByRole('heading', { name: 'Bob' })).toBeVisible()
    expect(screen.queryAllByText(/Could not save contact/)).toHaveLength(0)
    if (action === 'failure') expect(backupContacts).not.toHaveBeenCalled()
    else expect(backupContacts).toHaveBeenCalledWith(readContacts())
    click('Cancel')
    click('Contacts')
    if (action === 'delete') expect(screen.queryByRole('button', { name: 'Alice' })).not.toBeInTheDocument()
    else expect(screen.getByRole('button', { name: action === 'save' ? 'Alex' : 'Alice' })).toBeVisible()
  })

  it('requires reopening Edit to turn off a replacement permission, even for the same key', async () => {
    vi.stubGlobal('PointerEvent', MouseEvent)
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    const key = 'ab'.repeat(32)
    await saveContact(alice, 'Alice', undefined, key)
    const backupContacts = vi.fn(async () => {})
    renderPage({ backupContacts })
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
    const unlink = () => fireEvent.click(screen.getByRole('checkbox'))
    click('Alice')
    click('Edit contact')
    unlink()
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    await saveContact(alice, 'Alice', alice, null)
    await saveContact(alice, 'New', alice, key)
    fireEvent(window, new StorageEvent('storage', { key: 'contacts' }))
    await act(async () => {
      click('Save contact')
    })
    expect(readContacts()).toMatchObject([{ name: 'New', requestKey: key }])
    expect(screen.getAllByText(/Request permissions changed/).length).toBeGreaterThan(0)
    expect(backupContacts).not.toHaveBeenCalled()
    click('Cancel')
    click('Edit contact')
    expect(screen.getByLabelText('Name (optional)')).toHaveValue('New')
    unlink()
    click('Save contact')
    await waitFor(() => expect(backupContacts).toHaveBeenCalledOnce())
    expect(readContacts()[0].requestKey).toBeUndefined()
  })

  it('reports backup failures while saving and deleting contacts locally', async () => {
    const backupContacts = vi.fn().mockRejectedValue(new Error('Relay unavailable'))
    renderPage({ backupContacts })

    fireEvent.click(screen.getByRole('button', { name: 'New contact' }))
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: alice } })
    fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'Alice' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }))

    await waitFor(() => expect(console.error).toHaveBeenCalledWith('failed to backup contacts: Relay unavailable'))
    expect(backupContacts).toHaveBeenNthCalledWith(
      1,
      expect.arrayContaining([expect.objectContaining({ address: alice })]),
    )
    expect(readContacts()).toMatchObject([{ address: alice, name: 'Alice' }])
    expect(screen.queryByTestId('sheet-modal')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Alice' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete contact' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }))

    await waitFor(() => expect(console.error).toHaveBeenCalledTimes(2))
    expect(backupContacts).toHaveBeenNthCalledWith(2, [])
    expect(readContacts()).toEqual([])
    expect(screen.getByText('No contacts yet')).toBeInTheDocument()
  })

  it('keeps the contact sheet mounted while typing a name', async () => {
    const user = userEvent.setup()
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'New contact' }))
    const input = screen.getByLabelText('Name (optional)')
    await user.type(input, 'Alice')

    expect(screen.getByLabelText('Name (optional)')).toBe(input)
    expect(input).toHaveValue('Alice')
    expect(document.activeElement).toBe(input)
    expect(screen.getByTestId('sheet-modal')).toBeInTheDocument()
  })

  it('returns from a contact to the list without leaving the contacts page', async () => {
    await saveContact(alice, 'Alice')
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Alice' }))
    fireEvent.click(screen.getByRole('button', { name: 'Contacts' }))
    expect(screen.getByText('1 contact')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Alice' })).toBeInTheDocument()
  })

  it('lists recent payees apart from contacts and converts one on demand', async () => {
    await recordSentRecent(coffee, 1_700_000_000_000)
    await saveContact(alice, 'Alice')
    renderPage()

    expect(screen.getByText('Recent payees')).toBeInTheDocument()
    expect(screen.getByText('1 contact')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save as contact' }))
    fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'Coffee' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Contacts' }))
    expect(screen.getByText('2 contacts')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Coffee' })).toBeInTheDocument()
  })

  it('opens the saved contact, not a blank editor, from its recent row', async () => {
    await recordSentRecent(alice, 1_700_000_000_000)
    await saveContact(alice, 'Alice')
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Open contact' }))
    expect(screen.getByRole('heading', { name: 'Alice' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Name (optional)')).not.toBeInTheDocument()
  })

  it('keeps one contact with its stats when the destination is edited', async () => {
    await recordSentRecent(coffee, 1_700_000_000_000)
    await saveRecentAsContact(coffee, 'Coffee')
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Coffee' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: alice } })
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Contacts' }))

    expect(screen.getByText('1 contact')).toBeInTheDocument()
    expect(screen.getByText('1 send recorded locally')).toBeInTheDocument()
  })

  it('refuses to move a contact onto another contact destination', async () => {
    await saveContact(alice, 'Alice')
    await saveContact(coffee, 'Coffee')
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Alice' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: coffee } })
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }))
    await waitFor(() =>
      expect(screen.getAllByText('That address is already saved as another contact').length).toBeGreaterThan(0),
    )
  })

  it('shows only the selected contact payments, and rows still open the transaction', async () => {
    const paid: Tx = {
      amount: 500,
      boardingTxid: '',
      createdAt: 1_700_000_100,
      destination: coffee,
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: 'send-coffee',
      roundTxid: '',
      settled: true,
      type: 'sent',
    }
    const unrelated: Tx = { ...paid, destination: alice, redeemTxid: 'send-alice' }
    await saveContact(coffee, 'Coffee')
    const navigate = vi.fn()
    const { container } = renderPage({ txs: [paid, unrelated], navigate })

    fireEvent.click(screen.getByRole('button', { name: 'Coffee' }))
    expect(screen.getByText('Recent payments')).toBeInTheDocument()
    expect(container.querySelectorAll('.activity-row')).toHaveLength(1)
    expect(screen.getByText('Sent to Coffee')).toBeInTheDocument()

    fireEvent.click(container.querySelector('.activity-row')!)
    expect(navigate).toHaveBeenCalledWith(Pages.Transaction)
  })
})
