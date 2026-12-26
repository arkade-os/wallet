import { useContext, useEffect } from 'react'
import Header from '../../../components/Header'
import Content from '../../../components/Content'
import Padded from '../../../components/Padded'
import WarningBox from '../../../components/Warning'
import { CashContext } from '../../../providers/cash'
import { useTranslation } from '../../../providers/language'

export default function CashUnavailable() {
  const { pendingToken } = useContext(CashContext)
  const { t } = useTranslation()
  useEffect(() => {
    pendingToken.current = undefined
  }, [pendingToken])
  return (
    <>
      <Header text={t('cash.arkadeCash')} back />
      <Content>
        <Padded>
          <WarningBox text={t('cash.unavailableForWallet')} />
        </Padded>
      </Content>
    </>
  )
}
