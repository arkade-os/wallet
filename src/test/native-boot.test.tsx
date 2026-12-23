import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MnemonicIdentity } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NativeStatePayload } from '../lib/nativeStateBackup'
import { MNEMONIC_STORAGE_KEY, NSEC_STORAGE_KEY } from '../lib/storageKeys'
import { installNativeHost, removeNativeHost } from './nativeHost'

const backupPassword = 'fixture backup password'
const mnemonic = 'abandon '.repeat(11) + 'about'
let publicKey: string
let host: ReturnType<typeof installNativeHost>

beforeEach(async () => {
  vi.resetModules()
  localStorage.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('location', { reload: vi.fn() })
  host = installNativeHost()
  publicKey = hex.encode(await MnemonicIdentity.fromMnemonic(mnemonic, { isMainnet: false }).compressedPublicKey())
})
afterEach(() => {
  removeNativeHost()
  vi.unstubAllGlobals()
})

/** Starts the app anew on what is in the storage. */
const start = async () => {
  vi.resetModules()
  const { default: NativeBoot } = await import('../components/NativeBoot')
  render(
    <NativeBoot>
      <main>Wallet app</main>
    </NativeBoot>,
  )
}
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const goBack = async () => {
  const { handleNativeBack } = await import('../lib/nativeBack')
  act(() => void handleNativeBack())
}

const backup = async (credential: string) => {
  const payload: NativeStatePayload = {
    version: 1,
    createdAt: 1,
    network: 'mutinynet',
    publicKey,
    localStorage: {
      wallet: JSON.stringify({ network: 'mutinynet', pubkey: publicKey, nextRollover: 0 }),
      config: JSON.stringify({ operatorUrl: 'https://mutinynet.arkade.sh', pubkey: publicKey }),
    },
    credentials: { [MNEMONIC_STORAGE_KEY]: credential, [NSEC_STORAGE_KEY]: null },
    indexedDb: [],
    sqlite: 'opaque host snapshot',
  }
  const { encryptNativeState } = await import('../lib/nativeStateBackup')
  return JSON.stringify(await encryptNativeState(payload, backupPassword))
}

const chooseBackup = async (file: string) => {
  host.files.push(file)
  press('Restore encrypted wallet backup')
  fireEvent.change(await screen.findByLabelText('Backup password'), { target: { value: backupPassword } })
  fireEvent.click(screen.getByRole('checkbox'))
  press('Choose backup and restore')
}

describe('an interrupted restore', () => {
  /** Leaves what a restore has written before the vault fails under it. */
  const interrupt = async (credential: string) => {
    const file = await backup(credential)
    const { restoreNativeState } = await import('../lib/nativeStateBackup')
    await (await import('../lib/secretStore')).initializeSecretStore()
    host.refuse('secret_set')
    await expect(restoreNativeState(file, backupPassword)).rejects.toThrow('Secure wallet storage is unavailable')
    return file
  }
  const credential = btoa('x'.repeat(64))

  it('is finished with the same file', async () => {
    const file = await interrupt(credential)
    await start()
    expect(await screen.findByRole('heading', { name: 'Finish restoring your wallet' })).toHaveFocus()
    await chooseBackup(file)
    await waitFor(() => expect(window.location.reload).toHaveBeenCalledOnce())
    expect(host.vault.get(MNEMONIC_STORAGE_KEY)).toBe(credential)
    expect(JSON.parse(localStorage.getItem('wallet')!).pubkey).toBe(publicKey)
  })

  it('is discarded only after a confirmation, and then the app starts empty', async () => {
    await interrupt(credential)
    host.vault.set(MNEMONIC_STORAGE_KEY, credential)
    await start()
    await screen.findByRole('heading', { name: 'Finish restoring your wallet' })

    for (const leave of [
      () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }),
      () => press('Cancel'),
      goBack,
    ]) {
      press('Discard restore')
      expect(await screen.findByRole('dialog', { name: 'Discard this restore?' })).toHaveAccessibleDescription(
        /removes the wallet data and the key/,
      )
      await leave()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    }
    expect(host.vault.size).toBe(1)

    press('Discard restore')
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard restore' }))
    expect(await screen.findByText('Wallet app')).toBeInTheDocument()
    expect(host.vault.size).toBe(0)
    expect(host.invoke).toHaveBeenCalledWith('plugin:wallet-sql|erase', {})
    expect(localStorage.getItem('arkade-native-state-import')).toBeNull()
  })

  it('stays, with the reason, when it could not be discarded', async () => {
    await interrupt(credential)
    host.refuse('erase')
    await start()
    await screen.findByRole('heading', { name: 'Finish restoring your wallet' })
    press('Discard restore')
    const sheet = within(await screen.findByRole('dialog'))
    fireEvent.click(sheet.getByRole('button', { name: 'Discard restore' }))
    expect(await sheet.findByText('The app could not read or write its data. Try again.')).toBeInTheDocument()
    expect(localStorage.getItem('arkade-native-state-import')).not.toBeNull()
    fireEvent.click(sheet.getByRole('button', { name: 'Discard restore' }))
    expect(await screen.findByText('Wallet app')).toBeInTheDocument()
  })
})
