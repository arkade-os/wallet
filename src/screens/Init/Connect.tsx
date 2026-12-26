import { useContext, useEffect, useRef, useState } from 'react'
import type { NetworkName } from '@arkade-os/sdk'
import { FlowContext } from '../../providers/flow'
import Content from '../../components/Content'
import { WalletContext } from '../../providers/wallet'
import LoadingLogo from '../../components/LoadingLogo'
import Header from '../../components/Header'
import { setPrivateKey } from '../../lib/privateKey'
import { forgetStoredSecret, setMnemonic } from '../../lib/mnemonic'
import { isNativeHost } from '../../lib/nativeBridge'
import { clearNativeRepositories } from '../../lib/nativeRepositories'
import { clearSecrets, hasStoredSecret } from '../../lib/secretStore'
import { readConfigFromStorage } from '../../lib/storage'
import { consoleError } from '../../lib/logs'
import { useLoadingStatus } from '../../hooks/useLoadingStatus'
import { setLoadingStatus } from '../../lib/loadingStatus'
import { ConfigContext } from '../../providers/config'
import { NavigationContext, Pages } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'
import { useTranslation } from '../../providers/language'

export default function InitConnect() {
  const { config, updateConfig } = useContext(ConfigContext)
  const { initInfo, setInitInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { operatorInfo } = useContext(OperatorContext)
  const { initWallet } = useContext(WalletContext)
  const { t } = useTranslation()

  const loadingStatus = useLoadingStatus()
  const [error, setError] = useState<string>()
  const [initialized, setInitialized] = useState(false)
  const [connectDone, setConnectDone] = useState(false)
  const vaultWasEmpty = useRef(isNativeHost() && !hasStoredSecret())

  const { password, privateKey, mnemonic, walletMode, passkeyPrf, passkeyUnlock } = initInfo

  useEffect(() => {
    if (isNativeHost() && initInfo.fromVault && (mnemonic || privateKey)) {
      initWallet({ mnemonic, privateKey, restoring: true })
        .then(() => setInitialized(true))
        .catch(abortConnectionWithError)
      return
    }
    if (passkeyPrf && mnemonic) {
      // A passkey wallet stores no secret, and an abandoned attempt's would be decrypted as its words.
      forgetStoredSecret()
        .then(() => initWallet({ mnemonic, walletMode, restoring: initInfo.restoring, passkeyUnlock }))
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
        .then(() => initWallet({ mnemonic, walletMode, restoring: initInfo.restoring, passkeyUnlock }))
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
    // Only the boot knows what to do with a key in the vault that has no wallet.
    if (error && isNativeHost() && hasStoredSecret()) return window.location.reload()
    setInitInfo({
      ...initInfo,
      password: undefined,
      privateKey: undefined,
      mnemonic: undefined,
      walletMode: undefined,
      passkeyPrf: undefined,
      passkeyUnlock: undefined,
      fromVault: undefined,
    })
    navigate(error ? Pages.Init : Pages.Wallet)
  }

  /** A key or rows without a wallet record would stop the next attempt, and every restore of a backup. */
  const takeBack = async () => {
    const publicKey = readConfigFromStorage()?.pubkey
    // A restore can find older rows of the same wallet, which are not from this attempt.
    if (publicKey && publicKey !== config.pubkey && !initInfo.restoring)
      await clearNativeRepositories({ network: operatorInfo.network as NetworkName, publicKey })
    await clearSecrets()
    updateConfig({ ...config, pubkey: '' })
  }

  const abortConnectionWithError = async (err: any) => {
    consoleError(err, 'Error during connection:')
    if (vaultWasEmpty.current)
      await takeBack().catch((error) => consoleError(error, 'Error removing the failed wallet'))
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
