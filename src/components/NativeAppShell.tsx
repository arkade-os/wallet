import { useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { isNativeHost } from '../lib/nativeBridge'
import { invokeWalletHost, isNativeAndroid, listenWalletHost, nativeAppIntent } from '../lib/nativePlatform'
import { configureNativeBackground } from '../lib/nativeBackground'
import { getNativeBackCount, subscribeNativeBack } from '../lib/nativeBack'
import { useNativeHostEvents } from '../hooks/useNativeHostEvents'
import type { AppIntentState } from '../lib/appIntent'
import { consoleError } from '../lib/logs'
import { NavigationContext, Pages } from '../providers/navigation'
import { FlowContext } from '../providers/flow'
import { WalletContext } from '../providers/wallet'
import { ConfigContext } from '../providers/config'
import { useTranslation } from '../providers/language'
import Button from './Button'
import SignerPrompt from './signers/SignerPrompt'

const ROOT_SCREENS = new Set([Pages.Wallet, Pages.Init, Pages.Unlock, Pages.Loading, Pages.Unavailable])

export default function NativeAppShell({ children }: { children: ReactNode }) {
  const { screen, goBack } = useContext(NavigationContext)
  const { appIntent, setAppIntent } = useContext(FlowContext)
  const { reloadWallet, wallet, signerLink, authState, dataReady } = useContext(WalletContext)
  const { config, configLoaded } = useContext(ConfigContext)
  const { t } = useTranslation()
  const [incoming, setIncoming] = useState<AppIntentState>()
  const [voucherLink, setVoucherLink] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [resumeCount, setResumeCount] = useState(0)
  const overlayCount = useSyncExternalStore(subscribeNativeBack, getNativeBackCount)
  const canOpenRequest = !appIntent && ROOT_SCREENS.has(screen) && overlayCount === 0
  const seen = useRef<{ url: string; at: number }>()
  const current = useRef({ appIntent, setAppIntent, canOpenRequest })
  current.current = { appIntent, setAppIntent, canOpenRequest }
  useNativeHostEvents({
    backEnabled: overlayCount > 0 || !ROOT_SCREENS.has(screen) || Boolean(appIntent),
    onBack: () => {
      if (current.current.appIntent) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      else goBack()
    },
    onResume: () => {
      setResumeCount((count) => count + 1)
      void reloadWallet().catch(consoleError)
    },
  })

  useEffect(() => {
    if (!isNativeHost()) return
    let stopped = false
    const disposers: (() => void)[] = []
    const listen = async (name: string, callback: (value: any) => void) => {
      const dispose = await listenWalletHost(name, callback)
      if (stopped) dispose()
      else disposers.push(dispose)
    }
    const receive = (url: unknown) => {
      if (stopped || typeof url !== 'string' || (url === seen.current?.url && Date.now() - seen.current.at < 1500))
        return
      const intent = nativeAppIntent(url)
      if (!intent) {
        if (/^(?:https:\/\/arkade\.money\/?#)?(?:(?:web\+)?arkade:\/\/)?t?arkadecash1/i.test(url)) setVoucherLink(true)
        return
      }
      seen.current = { url, at: Date.now() }
      if (current.current.canOpenRequest && !current.current.appIntent) {
        current.current.appIntent = intent
        current.current.setAppIntent(intent)
      } else {
        setDismissed(false)
        setIncoming(intent)
      }
    }
    let reads = Promise.resolve()
    const readPending = () => {
      reads = reads
        .then(async () => {
          if (stopped) return
          const urls = await invokeWalletHost('pending_intents')
          if (Array.isArray(urls)) urls.forEach(receive)
        })
        .catch(consoleError)
      return reads
    }
    void listen('intent', () => void readPending())
      .then(readPending)
      .catch(consoleError)
    return () => {
      stopped = true
      disposers.forEach((dispose) => dispose())
    }
  }, [])

  useEffect(() => {
    if (!isNativeAndroid() || !configLoaded || (config.notifications && !dataReady)) return
    void configureNativeBackground(config.notifications, wallet.signer ? 0 : wallet.nextRollover).catch(consoleError)
  }, [config.notifications, configLoaded, wallet.nextRollover, wallet.signer, dataReady, resumeCount])

  if (!isNativeHost()) return <>{children}</>
  return (
    <div className='native-app-shell'>
      {wallet.signer && voucherLink ? (
        <div role='status' className='native-incoming-link'>
          <p>{t('cash.unavailableForWallet')}</p>
          <Button secondary label={t('common.dismiss')} onClick={() => setVoucherLink(false)} />
        </div>
      ) : null}
      {incoming && (!dismissed || canOpenRequest) ? (
        <div role='status' className='native-incoming-link flex-wrap'>
          <div className='w-full min-w-0'>
            <p>{t('native.requestWaiting')}</p>
            {!canOpenRequest ? <p className='text-xs'>{t('native.requestBusy')}</p> : null}
          </div>
          {!canOpenRequest ? (
            <Button className='flex-1' secondary label={t('common.dismiss')} onClick={() => setDismissed(true)} />
          ) : null}
          <Button
            className='flex-1'
            label={t('native.openRequest')}
            disabled={!canOpenRequest}
            onClick={() => {
              if (!current.current.canOpenRequest || current.current.appIntent) return
              current.current.appIntent = incoming
              current.current.setAppIntent(incoming)
              setIncoming(undefined)
              setDismissed(false)
            }}
          />
        </div>
      ) : null}
      <div className='native-app-content' data-wallet-locked={authState === 'locked'}>
        {children}
      </div>
      {signerLink ? <SignerPrompt link={signerLink} /> : null}
    </div>
  )
}
