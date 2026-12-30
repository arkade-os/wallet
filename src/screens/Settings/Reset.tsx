import { useContext, useState } from 'react'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import { WalletContext } from '../../providers/wallet'
import Padded from '../../components/Padded'
import Content from '../../components/Content'
import ErrorMessage from '../../components/Error'
import Header from './Header'
import Text, { TextSecondary } from '../../components/Text'
import Checkbox from '../../components/Checkbox'
import Wallet from '../../icons/Wallet'
import CenterScreen from '../../components/CenterScreen'
import FlexCol from '../../components/FlexCol'
import { useTranslation } from '../../providers/language'

export default function Reset({ retry = false }: { retry?: boolean }) {
  const { resetWallet } = useContext(WalletContext)
  const { t } = useTranslation()

  const [disabled, setDisabled] = useState(!retry)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(retry ? t('settings.resetFailed') : '')

  const handleCheck = () => {
    setDisabled(!disabled)
  }

  const handleReset = async () => {
    setError('')
    setLoading(true)
    try {
      await resetWallet()
      location.reload()
    } catch {
      console.error('Could not reset the wallet')
      setError(t('settings.resetFailed'))
      setLoading(false)
    }
  }

  return (
    <>
      <Header text={t('settings.resetWallet')} back={!retry} />
      <Content noRefresh={retry}>
        <Padded>
          <ErrorMessage error={Boolean(error)} text={error} />
          {!retry && (
            <CenterScreen>
              <Wallet />
              <Text>{t('settings.didYouBackup')}</Text>
              <TextSecondary>{t('settings.cannotUndo')}</TextSecondary>
            </CenterScreen>
          )}
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <FlexCol gap='0.5rem'>
          {!retry && <Checkbox onChange={handleCheck} text={t('settings.iHaveBackedUp')} />}
          <Button
            disabled={disabled || loading}
            label={t(retry ? 'common.tryAgain' : 'settings.resetWallet')}
            onClick={handleReset}
            red
            loading={loading}
          />
        </FlexCol>
      </ButtonsOnBottom>
    </>
  )
}
