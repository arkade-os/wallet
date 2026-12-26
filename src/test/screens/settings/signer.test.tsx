import { hex } from '@scure/base'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { proveSigner } from '../../../lib/signers/pair'
import { SignerError, type SignerDriver, type SignerRecordV1 } from '../../../lib/signers/types'
import Signer from '../../../screens/Settings/Signer'
import { fakeDriver, fakeLink, fakeRecord, type FakeLink } from '../../components/signers/fakeLink'

vi.mock('../../../lib/signers/pair', () => ({ proveSigner: vi.fn() }))

let link: FakeLink
const show = (driver: Partial<SignerDriver> = {}, record: Partial<SignerRecordV1> = {}) => {
  link = fakeLink(fakeDriver(driver))
  render(<Signer link={link} record={{ ...fakeRecord, ...record }} />)
}
const check = () => screen.getByRole('button', { name: 'Check hardware wallet' })

beforeEach(() => vi.mocked(proveSigner).mockReset().mockResolvedValue(fakeRecord))

describe('Settings: hardware wallet', () => {
  it('shows the device, what it signs, and what to do without it', () => {
    show()
    expect(screen.getByTestId('Name')).toHaveTextContent('Test card')
    expect(screen.getByText('Payments and swaps')).toBeInTheDocument()
    expect(screen.getByText('Deposits, renewals and recovery of coins')).toBeInTheDocument()
    expect(screen.getByText('Logins, for example to buy or sell bitcoin')).toBeInTheDocument()
    expect(screen.getByText('Check the amount here. The card cannot show it.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'If you lose the card' })).toBeInTheDocument()
    expect(screen.getByText(/^Your recovery words restore this wallet/)).toBeInTheDocument()
  })

  it('shows the whole key and copies it', async () => {
    const user = userEvent.setup()
    show()
    await user.click(screen.getByRole('button', { name: `Copy ${fakeRecord.publicKey}` }))
    expect(await navigator.clipboard.readText()).toBe(fakeRecord.publicKey)
  })

  it('claims nothing that the device did not prove or can show itself', () => {
    show({ signs: 'transaction' }, { capabilities: ['tapscript'] })
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Payments and swaps'])
    expect(screen.queryByText(/^Check the amount here/)).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Before you sign' })).toBeNull()
  })

  it('can disconnect an open session, and only that', async () => {
    show()
    expect(screen.getByTestId('Connection')).toHaveTextContent('Not connected')
    act(() => link.publish({ transport: { id: 'nfc', approval: 'job', enabled: true } }))
    expect(screen.getByTestId('Connection')).toHaveTextContent('Only while it signs')
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull()

    act(() => link.publish({ connected: true }))
    expect(screen.getByTestId('Connection')).toHaveTextContent('Connected')
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(link.calls).toEqual(['close'])
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull()
  })

  it('checks the key of this wallet', async () => {
    show()
    await userEvent.click(check())
    expect(await screen.findByText('It works and belongs to this wallet.')).toBeInTheDocument()
    expect(link.runs).toEqual([{ title: 'Check hardware wallet', options: undefined }])
    expect(proveSigner).toHaveBeenCalledExactlyOnceWith(link, hex.decode(fakeRecord.publicKey))
  })

  it('shows only what the last check found, and nothing while one runs', async () => {
    let finish: (record: SignerRecordV1) => void = () => {}
    show()
    vi.mocked(proveSigner).mockRejectedValueOnce(new SignerError('wrong-signer', 'This is another card.'))
    await userEvent.click(check())
    expect(await screen.findByText('This is another card.')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('This is another card.')

    vi.mocked(proveSigner).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    await userEvent.click(check())
    expect(check()).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    await act(async () => finish(fakeRecord))
    expect(screen.getByRole('status')).toHaveTextContent('It works and belongs to this wallet.')

    vi.mocked(proveSigner).mockRejectedValueOnce(new SignerError('cancelled'))
    await userEvent.click(check())
    await waitFor(() => expect(check()).not.toHaveAttribute('aria-busy'))
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  })
})
