import { useContext, useState } from 'react'
import { PasskeyCancelled } from '@arkade-os/sdk'
import { WalletContext } from '../../providers/wallet'
import { consoleError } from '../../lib/logs'
import { defaultPassword } from '../../lib/constants'
import { isNativeHost } from '../../lib/nativeBridge'
import NeedsPassword from '../../components/NeedsPassword'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import ErrorMessage from '../../components/Error'
import Padded from '../../components/Padded'
import Header from '../../components/Header'
import { NavigationContext, Pages } from '../../providers/navigation'
import { useTranslation } from '../../providers/language'

export default function Unlock() {
  const { navigate } = useContext(NavigationContext)
  const { wallet, unlockWallet, unlockWithPasskey } = useContext(WalletContext)
  const { t } = useTranslation()

  const [error, setError] = useState('')
  const [unlocking, setUnlocking] = useState(false)

  const handleUnlock = async (password: string) => {
    setError('')
    setUnlocking(true)
    try {
      // A native wallet that could not start ends up here, also one whose owner never set a password.
      await unlockWallet(isNativeHost() ? password || defaultPassword : password)
      navigate(Pages.Wallet)
    } catch (err) {
      setUnlocking(false)
      if (!wallet.signer && err instanceof Error && err.message === 'Invalid password') {
        return setError(t('unlock.invalidPassword'))
      }
      consoleError(err, 'error unlocking wallet')
      setError(t('unlock.connectionFailed'))
    }
  }

  const handlePasskey = async () => {
    setError('')
    setUnlocking(true)
    try {
      await unlockWithPasskey()
      navigate(Pages.Wallet)
    } catch (err) {
      setUnlocking(false)
      if (err instanceof PasskeyCancelled) return
      consoleError(err, 'error unlocking wallet with passkey')
      setError(t('unlock.passkeyFailed'))
    }
  }

  // While unlocking, render nothing — the boot animation from App.tsx
  // covers this loading state visually.
  if (unlocking) return null

  if (wallet.signer) {
    return (
      <>
        <Header text={t('signer.notOpened')} />
        <Content>
          <Padded>
            <ErrorMessage error text={error || t('unlock.connectionFailed')} />
          </Padded>
        </Content>
        <ButtonsOnBottom>
          <Button onClick={() => handleUnlock('')} label={t('common.tryAgain')} />
        </ButtonsOnBottom>
      </>
    )
  }

  return (
    <>
      <Header text={t('unlock.title')} />
      <NeedsPassword error={error} onPassword={handleUnlock} onPasskey={handlePasskey} />
    </>
  )
}
