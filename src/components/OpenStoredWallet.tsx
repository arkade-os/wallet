import { useState } from 'react'
import { useClearOnBackground } from '../hooks/useClearOnBackground'
import { defaultPassword } from '../lib/constants'
import { extractError } from '../lib/error'
import { getMnemonic, hasMnemonic } from '../lib/mnemonic'
import { getPrivateKey } from '../lib/privateKey'
import type { InitInfo } from '../providers/flow'
import { useTranslation } from '../providers/language'
import Button from './Button'
import ErrorMessage from './Error'
import InputPassword from './InputPassword'

/** Hands the secret in the vault to the app, which restores its wallet as from a recovery phrase. */
export default function OpenStoredWallet({ onOpened }: { onOpened: (secret: InitInfo) => void }) {
  const { t } = useTranslation()
  // Undefined until the secret turns out to have a password of its user.
  const [password, setPassword] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useClearOnBackground(() => setPassword((password) => password && ''))

  const open = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    const current = password ?? defaultPassword
    try {
      const secret = hasMnemonic()
        ? { mnemonic: await getMnemonic(current) }
        : { privateKey: await getPrivateKey(current) }
      onOpened({ ...secret, restoring: true, fromVault: true })
    } catch (error) {
      setBusy(false)
      const wrongPassword = (error instanceof DOMException || error instanceof Error) && error.name === 'OperationError'
      if (!wrongPassword) setError(extractError(error))
      else if (password === undefined) setPassword('')
      else setError(t('unlock.invalidPassword'))
    }
  }

  return (
    <>
      {password === undefined ? null : (
        <InputPassword
          focus
          label={t('unlock.insertPassword')}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          onEnter={open}
          placeholder={t('unlock.passwordPlaceholder')}
        />
      )}
      <div role='alert'>
        <ErrorMessage error={Boolean(error)} text={error} />
      </div>
      <Button label={t('native.openWallet')} loading={busy} disabled={busy || password === ''} onClick={open} />
    </>
  )
}
