import { useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { isNativeHost } from '../lib/nativeBridge'
import {
  invokeWalletHost,
  isNativeAndroid,
  listenWalletHost,
  nativeAppIntent,
  type NativeIntent,
} from '../lib/nativePlatform'
import { configureNativeBackground } from '../lib/nativeBackground'
import { getNativeBackCount, subscribeNativeBack } from '../lib/nativeBack'
import { useNativeHostEvents } from '../hooks/useNativeHostEvents'
import { consoleError } from '../lib/logs'
import { NavigationContext, Pages } from '../providers/navigation'
import { FlowContext } from '../providers/flow'
import { WalletContext } from '../providers/wallet'
import { ConfigContext } from '../providers/config'
import { useTranslation } from '../providers/language'
import Button from './Button'
import SignerPrompt from './signers/SignerPrompt'

const ROOT_SCREENS = new Set([Pages.Wallet, Pages.Init, Pages.Unlock, Pages.Loading, Pages.Unavailable])
const MAX_WAITING = 8

export default function NativeAppShell({ children }: { children: ReactNode }) {
  const { screen, goBack, navigate } = useContext(NavigationContext)
  const { appIntent, setAppIntent, setNoteInfo } = useContext(FlowContext)
  const { reloadWallet, wallet, signerLink, authState, initialized, dataReady, pendingCashToken, nextNativeReminder } =
    useContext(WalletContext)
  const reminder = wallet.signer ? 0 : (nextNativeReminder ?? wallet.nextRollover)
  const { config, configLoaded } = useContext(ConfigContext)
  const { t, language } = useTranslation()
  const [queue, setQueue] = useState<NativeIntent[]>([])
  const [incoming] = queue
  const [overflow, setOverflow] = useState(false)
  const [linkFailed, setLinkFailed] = useState(false)
  const [voucherLink, setVoucherLink] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [resumeCount, setResumeCount] = useState(0)
  const overlayCount = useSyncExternalStore(subscribeNativeBack, getNativeBackCount)
  const canOpen = (intent: NativeIntent) => {
    if (appIntent || overlayCount > 0) return false
    if (intent.status === 'cash' || intent.status === 'note')
      return (
        screen === Pages.Wallet &&
        initialized &&
        dataReady &&
        (authState === 'authenticated' || authState === 'passwordless')
      )
    return ROOT_SCREENS.has(screen)
  }
  const canOpenRequest = incoming && canOpen(incoming)
  const seen = useRef<{ url: string; at: number }>()
  const open = (intent: NativeIntent) => {
    if (intent.status === 'cash') {
      if (wallet.signer) return setVoucherLink(true)
      if (!pendingCashToken) return setAppIntent({ status: 'invalid', error: 'bad-request' })
      pendingCashToken.current = intent.token
      navigate(Pages.CashClaim)
    } else if (intent.status === 'note') {
      setNoteInfo({ note: intent.note, satoshis: intent.satoshis })
    } else setAppIntent(intent)
  }
  const current = useRef({ appIntent, canOpen, open, hardware: !!wallet.signer, busy: false, waiting: 0 })
  current.current = { appIntent, canOpen, open, hardware: !!wallet.signer, busy: !!incoming, waiting: queue.length }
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
      if (!intent) return
      if (intent.status === 'cash' && current.current.hardware) return setVoucherLink(true)
      seen.current = { url, at: Date.now() }
      const state = current.current
      if (!state.busy && state.canOpen(intent)) {
        state.busy = true
        state.open(intent)
      } else {
        state.busy = true
        setDismissed(false)
        if (state.waiting++ >= MAX_WAITING) setOverflow(true)
        setQueue((waiting) => [intent, ...waiting.slice(0, MAX_WAITING - 1)])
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
    void listen('link-error', () => setLinkFailed(true)).catch(consoleError)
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
    void configureNativeBackground(config.notifications, reminder).catch(consoleError)
  }, [config.notifications, configLoaded, reminder, dataReady, resumeCount, language])

  if (!isNativeHost()) return <>{children}</>
  return (
    <div className='native-app-shell'>
      {wallet.signer && voucherLink ? (
        <div role='status' className='native-incoming-link'>
          <p>{t('cash.unavailableForWallet')}</p>
          <Button secondary label={t('common.dismiss')} onClick={() => setVoucherLink(false)} />
        </div>
      ) : null}
      {linkFailed ? (
        <div role='alert' className='native-incoming-link'>
          <p>{t('native.linkFailed')}</p>
          <Button secondary label={t('common.dismiss')} onClick={() => setLinkFailed(false)} />
        </div>
      ) : null}
      {incoming && (!dismissed || canOpenRequest) ? (
        <div role='status' className='native-incoming-link flex-wrap'>
          <div className='w-full min-w-0'>
            <p>{t('native.requestWaiting')}</p>
            {overflow ? <p>{t('native.requestOverflow')}</p> : null}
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
              if (!current.current.canOpen(incoming)) return
              current.current.open(incoming)
              setQueue((waiting) => waiting.slice(1))
              setOverflow(false)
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
