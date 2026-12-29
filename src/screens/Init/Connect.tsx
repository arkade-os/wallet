import { useContext, useEffect, useState } from 'react'
import { FlowContext } from '../../providers/flow'
import Content from '../../components/Content'
import { WalletContext } from '../../providers/wallet'
import LoadingLogo from '../../components/LoadingLogo'
import Header from '../../components/Header'
import { setPrivateKey } from '../../lib/privateKey'
import { forgetStoredSecret, setMnemonic } from '../../lib/mnemonic'
import { consoleError } from '../../lib/logs'
import { useLoadingStatus } from '../../hooks/useLoadingStatus'
import { setLoadingStatus } from '../../lib/loadingStatus'
import { NavigationContext, Pages } from '../../providers/navigation'
import { useTranslation } from '../../providers/language'

export default function InitConnect() {
  const { initInfo, setInitInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { initWallet } = useContext(WalletContext)
  const { t } = useTranslation()

  const loadingStatus = useLoadingStatus()
  const [error, setError] = useState<string>()
  const [initialized, setInitialized] = useState(false)
  const [connectDone, setConnectDone] = useState(false)

  const { password, privateKey, mnemonic, birthday, walletMode, passkeyPrf, passkeyUnlock } = initInfo

  useEffect(() => {
    if (passkeyPrf && mnemonic) {
      // A passkey wallet stores no secret, and an abandoned attempt's would be decrypted as its words.
      forgetStoredSecret()
      initWallet({ mnemonic, walletMode, restoring: initInfo.restoring, birthday, passkeyUnlock })
        .then(() => setInitialized(true))
        .catch(abortConnectionWithError)
      return
    }
    if (!password || (!mnemonic && !privateKey)) {
      abortConnectionWithError(new Error('Missing credentials'))
      return
    }
    if (mnemonic) {
      setMnemonic(mnemonic, password)
        .then(() => initWallet({ mnemonic, walletMode, restoring: initInfo.restoring, birthday, passkeyUnlock }))
        .then(() => setInitialized(true))
        .catch(abortConnectionWithError)
    } else if (privateKey) {
      setPrivateKey(privateKey, password)
        .then(() => initWallet({ privateKey, restoring: initInfo.restoring }))
        .then(() => setInitialized(true))
        .catch(abortConnectionWithError)
    }
  }, [])

  useEffect(() => {
    if (initialized) setConnectDone(true)
  }, [initialized])

  const handleExitComplete = () => {
    setInitInfo({
      ...initInfo,
      password: undefined,
      privateKey: undefined,
      mnemonic: undefined,
      birthday: undefined,
      walletMode: undefined,
      passkeyPrf: undefined,
      passkeyUnlock: undefined,
    })
    navigate(error ? Pages.Init : Pages.Wallet)
  }

  const abortConnectionWithError = (err: any) => {
    consoleError(err, 'Error during connection:')
    setLoadingStatus(t('init.connectionFailed'))
    setError(t('init.connectionFailed'))
    setConnectDone(true)
  }

  return (
    <>
      <Header text={t('init.connectingToOperator')} />
      <Content>
        <LoadingLogo
          text={loadingStatus || t('init.connectingToOperator')}
          exitMode={connectDone ? 'fly-up' : 'none'}
          onExitComplete={handleExitComplete}
          done={connectDone}
        />
      </Content>
    </>
  )
}
