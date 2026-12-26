import 'fake-indexeddb/auto'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installNativeHost, removeNativeHost } from '../nativeHost'
import { defaultPassword } from '../../lib/constants'

beforeEach(() => {
  vi.resetModules()
  localStorage.clear()
})
afterEach(removeNativeHost)

async function boot() {
  const { default: NativeBoot } = await import('../../components/NativeBoot')
  const { FlowProvider, FlowContext } = await import('../../providers/flow')
  function App() {
    const { initInfo } = useContext(FlowContext)
    if (initInfo.fromVault && initInfo.restoring && initInfo.privateKey) return <p>Restoring key</p>
    return <p>New wallet</p>
  }
  render(
    <NativeBoot>
      <FlowProvider>
        <App />
      </FlowProvider>
    </NativeBoot>,
  )
}

it.each([false, true])('can open a leftover vault key without rewriting it, password=%s', async (protectedKey) => {
  const { vault } = installNativeHost()
  await (await import('../../lib/secretStore')).initializeSecretStore()
  const { setPrivateKey } = await import('../../lib/privateKey')
  await setPrivateKey(crypto.getRandomValues(new Uint8Array(32)), protectedKey ? 'test password' : defaultPassword)
  const saved = new Map(vault)
  await boot()
  expect(await screen.findByRole('heading', { name: 'This device still has a wallet key' })).toHaveFocus()
  const open = screen.getByRole('button', { name: 'Open this wallet' })
  fireEvent.click(open)
  if (protectedKey) {
    const input = await screen.findByLabelText('Insert password')
    fireEvent.change(input, { target: { value: 'wrong password' } })
    fireEvent.click(open)
    expect(await screen.findByText('Invalid password')).toBeInTheDocument()
    fireEvent.change(input, { target: { value: 'test password' } })
    fireEvent.click(open)
  }
  expect(await screen.findByText('Restoring key')).toBeInTheDocument()
  expect(vault).toEqual(saved)
})

it.each(['VAULT_LOCKED', 'UNAVAILABLE'])('permits only a retry for %s', async (code) => {
  const { invoke } = installNativeHost()
  invoke.mockRejectedValueOnce(code + ': diagnostic')
  await boot()
  expect(await screen.findByRole('alert')).toHaveTextContent('Wallet storage unavailable')
  expect(screen.queryByText(/diagnostic/)).toBeNull()
  expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', { name: 'Try again' })])
})

it('confirms removal of a permanently lost key before starting over', async () => {
  const { invoke } = installNativeHost()
  invoke.mockRejectedValueOnce('KEY_LOST: diagnostic')
  localStorage.setItem('wallet', JSON.stringify({ pubkey: 'stored wallet' }))
  await boot()
  const remove = { name: 'Remove it and start new' }
  fireEvent.click(await screen.findByRole('button', remove))
  const confirmation = within(await screen.findByRole('dialog'))
  expect(localStorage.getItem('wallet')).not.toBeNull()
  expect(screen.queryByText(/diagnostic/)).toBeNull()
  fireEvent.click(confirmation.getByRole('button', remove))
  expect(await screen.findByText('New wallet')).toBeInTheDocument()
  expect(localStorage.getItem('wallet')).toBeNull()
})
