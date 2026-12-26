import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import Password from '../../../screens/Settings/Password'
import { WalletContext } from '../../../providers/wallet'
import { getMnemonic, setMnemonic } from '../../../lib/mnemonic'
import { getPrivateKey, setPrivateKey } from '../../../lib/privateKey'
import { clearSecrets, initializeSecretStore } from '../../../lib/secretStore'
import { isBiometricsSupported } from '../../../lib/biometrics'

const mnemonic = 'abandon '.repeat(11) + 'about'
const privateKey = new Uint8Array(32).fill(7)
const vault = new Map<string, string>()

beforeEach(async () => {
  localStorage.clear()
  const invoke = async (command: string, { key, value }: { key: string; value?: string }) => {
    if (command.endsWith('secret_get')) return vault.get(key) ?? null
    if (command.endsWith('secret_set')) vault.set(key, value!)
    else vault.delete(key)
  }
  Object.assign(window, { __ARKADE_NATIVE__: { version: 1 }, __TAURI__: { core: { invoke } } })
  await initializeSecretStore()
})
afterEach(async () => {
  await clearSecrets()
  Object.assign(window, { __ARKADE_NATIVE__: undefined, __TAURI__: undefined })
})

const mount = (wallet = {}) => {
  const updateWallet = vi.fn()
  render(
    <WalletContext.Provider value={{ wallet, updateWallet } as any}>
      <Password />
    </WalletContext.Provider>,
  )
  return updateWallet
}

const enterNewPassword = async (password: string) => {
  fireEvent.change(await screen.findByLabelText('Password'), { target: { value: password } })
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: password } })
  fireEvent.click(screen.getByRole('button', { name: 'Save password' }))
}

it.each(['words', 'private key'])('changes the password of %s in the native vault', async (kind) => {
  if (kind === 'words') await setMnemonic(mnemonic, 'old password')
  else await setPrivateKey(privateKey, 'old password')
  expect(isBiometricsSupported()).toBe(false)
  const updateWallet = mount({ passkeyId: 'old', passkeyRpId: 'example.com' })
  fireEvent.change(await screen.findByLabelText('Insert password'), { target: { value: 'old password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Unlock wallet' }))
  await enterNewPassword('new password')
  expect(await screen.findByText('Password changed')).toBeInTheDocument()
  expect(updateWallet).toHaveBeenCalledWith({ lockedByBiometrics: false, passkeyId: undefined, passkeyRpId: undefined })
  if (kind === 'words') expect(await getMnemonic('new password')).toBe(mnemonic)
  else expect(await getPrivateKey('new password')).toEqual(privateKey)
})
