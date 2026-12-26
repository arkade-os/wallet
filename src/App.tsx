import { AnimatePresence } from 'framer-motion'
import { ConfigContext } from './providers/config'
import { NavigationContext, pageComponent, Pages, type NavigationDirection } from './providers/navigation'
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isInAppBrowser } from './lib/browser'
import { detectJSCapabilities } from './lib/jsCapabilities'
import { WalletContext } from './providers/wallet'
import { emptySendInfo, FlowContext } from './providers/flow'
import { OperatorContext } from './providers/operator'
import { setBootAnimActive as syncBootAnimFlag } from './lib/logoAnchor'
import { PageTransition } from './components/PageTransition'
import BootError from './components/BootError'
import LoadingLogo from './components/LoadingLogo'
import { useReducedMotion } from './hooks/useReducedMotion'
import { useLoadingStatus } from './hooks/useLoadingStatus'
import { appSendNeedsDriver } from './lib/sendRouter'
import { SwapsContext } from './providers/swaps'
import { appIntentHandoff, nextAppIntentNavigation, redirectToCallback, type AppIntentState } from './lib/appIntent'
import { defaultPassword } from './lib/constants'
import { consoleError } from './lib/logs'
import DesktopWalletShell from './components/DesktopWalletShell'
import { OptionsContext } from './providers/options'
import { SettingsOptions } from './lib/types'
import { isNativeHost } from './lib/nativeBridge'
import { canOpenWithCachedOperator } from './lib/operator'
import CashUnavailable from './screens/Wallet/Cash/Unavailable'

const PASSWORDLESS_AUTO_RELOAD_KEY = 'passwordless-auto-reload-attempted'
const CASH_PAGES = new Set([Pages.Cash, Pages.CashDetail, Pages.CashIssue, Pages.CashClaim])
const DESKTOP_WALLET_PAGES = new Set([
  Pages.Activity,
  Pages.AccountDetail,
  Pages.BitcoinDetail,
  ...CASH_PAGES,
  Pages.AppAssets,
  Pages.AppAssetDetail,
  Pages.AppAssetImport,
  Pages.AppAssetMint,
  Pages.AppAssetMintSuccess,
  Pages.AppAssetReissue,
  Pages.AppAssetBurn,
  Pages.AppAssetsSettings,
  Pages.AppDfx,
  Pages.NotesRedeem,
  Pages.NotesForm,
  Pages.NotesSuccess,
  Pages.ReceiveQRCode,
  Pages.ReceiveSuccess,
  Pages.SendForm,
  Pages.SendDetails,
  Pages.SendSuccess,
  Pages.Settings,
  Pages.Transaction,
  Pages.Vtxos,
  Pages.Wallet,
  Pages.WalletSwap,
])
export const appReloader = {
  reload: () => window.location.reload(),
}

function PageAnimWrapper({
  children,
  animated,
  direction,
}: {
  children: ReactNode
  animated: boolean
  direction: NavigationDirection | 'none'
}) {
  if (!animated) return <>{children}</>
  return (
    <AnimatePresence mode='sync' initial={false} custom={direction}>
      {children}
    </AnimatePresence>
  )
}

export default function App() {
  const { operatorInfo } = useContext(OperatorContext)
  const { configLoaded } = useContext(ConfigContext)
  const { direction, navigate, screen } = useContext(NavigationContext)
  const { appIntent, initInfo, resetFlow, sendInfo, setAppIntent, setSendInfo } = useContext(FlowContext)
  const { option } = useContext(OptionsContext)
  const {
    authState,
    unlockWallet,
    walletLoaded,
    initialized,
    wallet,
    dataReady,
    loadError,
    devAutoInitFailed,
    revalidatingOperator,
  } = useContext(WalletContext)

  const { outcomeOf } = useContext(SwapsContext)
  const loadingStatus = useLoadingStatus()
  const isIAB = useMemo(() => isInAppBrowser(), [])
  const [isCapable, setIsCapable] = useState(false)
  const [jsCapabilitiesChecked, setJsCapabilitiesChecked] = useState(false)
  const [bootAnimActive, setBootAnimActive] = useState(false)
  // Syncs the external store before React re-renders, so Wallet reads
  // the correct value on the same frame LoadingLogo unmounts.
  const updateBootAnim = useCallback((active: boolean) => {
    syncBootAnimFlag(active)
    setBootAnimActive(active)
  }, [])
  const [bootAnimDone, setBootAnimDone] = useState(false)
  const [bootExitMode, setBootExitMode] = useState<'fly-to-target' | 'fly-up'>('fly-up')
  const [offlineBootFailed, setOfflineBootFailed] = useState(false)

  const operatorUnreachable = useRef(operatorInfo.unreachable)
  const passwordlessBootAttempted = useRef(false)
  const passwordlessReloadTimer = useRef<ReturnType<typeof setTimeout>>()
  const devAutoInitHomeRedirected = useRef(false)
  const appSendStarted = useRef<AppIntentState>()
  const hasDevAutoInit =
    import.meta.env.DEV &&
    Boolean(import.meta.env.VITE_DEV_NSEC || import.meta.env.VITE_DEV_MNEMONIC) &&
    import.meta.env.VITE_DEV_AUTO_INIT !== 'false' &&
    !devAutoInitFailed

  // lock screen orientation to portrait
  // this is a workaround for the issue with the screen orientation API
  // not being supported in some browsers
  const orientation = window.screen.orientation as any
  if (orientation && typeof orientation.lock === 'function') {
    orientation.lock('portrait').catch(() => {})
  }

  // Check JavaScript capabilities on mount
  useEffect(() => {
    detectJSCapabilities()
      .then((res) => setIsCapable(res.isSupported))
      .catch(() => setIsCapable(false))
      .finally(() => setJsCapabilitiesChecked(true))
  }, [])

  // Global escape key to go back to wallet
  useEffect(() => {
    if (!navigate) return
    const handleGlobalDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // Success already broadcast. Report sent. Anything earlier is a decline,
      // including connect. Read the txid before resetFlow clears it.
      if (appSendNeedsDriver(appIntent, sendInfo, outcomeOf)) {
        navigate(Pages.Wallet)
        return
      }
      const sent =
        screen === Pages.SendSuccess ||
        Boolean(appIntent?.status === 'send' && appIntent.committedOnchain) ||
        Boolean(sendInfo.swapId && outcomeOf(sendInfo.swapId) === 'claimed')
      const handoff = appIntentHandoff(appIntent, sent ? 'sent' : 'denied', sendInfo.txid)
      resetFlow()
      if (handoff) redirectToCallback(handoff.callback, handoff.params)
      else navigate(Pages.Wallet)
    }
    window.addEventListener('keydown', handleGlobalDown)
    return () => window.removeEventListener('keydown', handleGlobalDown)
  }, [navigate, appIntent, screen, sendInfo, outcomeOf])

  // A passkey wallet is set up without a password, so it needs its own mark here: the screen must
  // stay on Connect until it finishes, both before its pubkey exists and once that pubkey lands.
  const isSettingUpWallet = !!(initInfo.password || initInfo.privateKey || initInfo.passkeyPrf || initInfo.fromVault)

  useEffect(() => {
    if (!isNativeHost()) return
    const finish = () => {
      resetFlow()
      navigate(Pages.Wallet)
    }
    window.addEventListener('arkade-native-handoff', finish)
    return () => window.removeEventListener('arkade-native-handoff', finish)
  }, [resetFlow, navigate])

  useEffect(() => {
    if (isIAB) return navigate(Pages.InAppBrowser)
    if (isSettingUpWallet) return
    if (!walletLoaded) return navigate(Pages.Loading)
    // dev auto-init: stay on loading screen while VITE_DEV_NSEC/MNEMONIC initializes the wallet
    if (import.meta.env.DEV && (import.meta.env.VITE_DEV_NSEC || import.meta.env.VITE_DEV_MNEMONIC) && !initialized)
      return
    if (!wallet.pubkey) return navigate(Pages.Init)
    if (authState === 'locked') return navigate(Pages.Unlock)
    // boot a ready wallet home from Init — do not list `screen` as a dep:
    // that retriggers the no-pubkey → Init redirect and bounces Restore/Create
    if (screen === Pages.Init && (authState === 'authenticated' || authState === 'passwordless')) {
      return navigate(Pages.Wallet)
    }
  }, [walletLoaded, wallet.pubkey, authState, initInfo, hasDevAutoInit, initialized])

  const prefersReduced = useReducedMotion()
  const effectiveDirection = prefersReduced ? 'none' : direction
  const shouldAnimatePage = !prefersReduced && !hasDevAutoInit
  const isDevAutoInitializing = hasDevAutoInit && !initialized

  // New users (no wallet in storage) skip straight to Init — the logo morph animation
  // serves as the intro visual while the operator and JS capability checks resolve in the background.
  // Init doesn't need the operator or crypto until "Create wallet" is clicked.
  const operatorReady = operatorInfo.signerPubkey || operatorInfo.unreachable
  const isNewUser = walletLoaded && !wallet.pubkey && !isDevAutoInitializing
  const allChecksReady = jsCapabilitiesChecked && configLoaded && operatorReady
  const hasStoredWallet = walletLoaded && !!wallet.pubkey
  const operatorBlocksBoot =
    operatorInfo.unreachable && (!canOpenWithCachedOperator(wallet, operatorInfo) || offlineBootFailed)
  const operatorUnavailable = operatorInfo.unreachable || revalidatingOperator
  const receiveUnavailable = initialized && operatorUnavailable && screen === Pages.ReceiveQRCode
  const shouldShowUnlock = hasStoredWallet && authState === 'locked'
  const bootReady = jsCapabilitiesChecked && configLoaded && (operatorReady || hasStoredWallet)

  // Hold the loading screen until wallet data is ready, except while the connect
  // page is showing so it can run swap recovery before navigating.
  const isConnectIntent = appIntent?.status === 'connect'
  const showReturningHome =
    hasStoredWallet &&
    isCapable &&
    !dataReady &&
    !loadError &&
    !appIntent &&
    !isSettingUpWallet &&
    !isIAB &&
    (authState === 'passwordless' || authState === 'authenticated')
  const shouldHoldOnLoading =
    hasStoredWallet &&
    (!initialized ||
      (!dataReady && !(isConnectIntent && screen === Pages.AppIntent) && screen !== Pages.InitConnect)) &&
    authState !== 'locked' &&
    !isSettingUpWallet

  useEffect(() => {
    passwordlessBootAttempted.current = false
  }, [wallet.pubkey, authState])

  useEffect(() => {
    return () => {
      if (passwordlessReloadTimer.current) clearTimeout(passwordlessReloadTimer.current)
    }
  }, [])

  useEffect(() => {
    operatorUnreachable.current = operatorInfo.unreachable
    if (operatorInfo.unreachable) return
    setOfflineBootFailed(false)
    passwordlessBootAttempted.current = false
  }, [operatorInfo.unreachable])

  useEffect(() => {
    if (receiveUnavailable) navigate(Pages.Wallet)
  }, [navigate, receiveUnavailable])

  useEffect(() => {
    if (!operatorInfo.url) return
    if (!allChecksReady) return
    if (operatorBlocksBoot || !isCapable || isIAB) return
    if (!wallet.pubkey || initialized) return
    if (authState !== 'passwordless') return
    if (passwordlessBootAttempted.current) return

    passwordlessBootAttempted.current = true
    unlockWallet(defaultPassword).catch((err) => {
      consoleError(err, 'error auto-initializing passwordless wallet')
      if (operatorUnreachable.current) {
        setOfflineBootFailed(true)
        return
      }
      if (operatorInfo.unreachable) return
      try {
        if (sessionStorage.getItem(PASSWORDLESS_AUTO_RELOAD_KEY)) return
        sessionStorage.setItem(PASSWORDLESS_AUTO_RELOAD_KEY, 'true')
        passwordlessReloadTimer.current = setTimeout(() => appReloader.reload(), 1_000)
      } catch {
        // ignore session storage errors; keep the app on loading instead of retry-looping
      }
    })
  }, [
    allChecksReady,
    operatorBlocksBoot,
    isCapable,
    isIAB,
    wallet.pubkey,
    initialized,
    authState,
    unlockWallet,
    operatorInfo.url,
    operatorInfo.unreachable,
  ])

  useEffect(() => {
    if (!hasDevAutoInit) devAutoInitHomeRedirected.current = false
  }, [hasDevAutoInit])

  useEffect(() => {
    if (!hasDevAutoInit) return
    if (!initialized || !dataReady || !wallet.pubkey || authState !== 'authenticated') return
    if (appIntent) return
    if (devAutoInitHomeRedirected.current) return
    devAutoInitHomeRedirected.current = true
    if (screen !== Pages.Wallet) navigate(Pages.Wallet)
  }, [hasDevAutoInit, initialized, dataReady, wallet.pubkey, authState, screen, navigate, appIntent])

  const intentReady = Boolean(
    wallet.pubkey &&
      // A new wallet without a password stays "passwordless" until the next start. Native apps get links before that.
      (authState === 'authenticated' || (isNativeHost() && authState === 'passwordless')) &&
      initialized &&
      (dataReady || isConnectIntent) &&
      !operatorUnavailable &&
      !isIAB &&
      !isSettingUpWallet &&
      jsCapabilitiesChecked &&
      isCapable,
  )

  // After the boot redirects above, so a connect or send link wins over "go home".
  useEffect(() => {
    const step = nextAppIntentNavigation(appIntent, intentReady)
    if (step === 'send') {
      if (appSendStarted.current === appIntent || appIntent?.status !== 'send') return
      appSendStarted.current = appIntent
      setAppIntent({ ...appIntent, started: true })
      setSendInfo({ ...emptySendInfo, recipient: appIntent.request })
      navigate(Pages.SendForm)
      return
    }
    if (step === 'none' || screen === Pages.AppIntent) return
    navigate(Pages.AppIntent)
  }, [appIntent, intentReady, navigate, screen, setAppIntent, setSendInfo])

  // `screen` starts at `Init` and Init is what bounces an existing wallet on,
  // so onboarding mounted every boot — invisible, but focusable and read aloud.
  const onboardingIsMoot = hasStoredWallet && authState === 'authenticated' && screen === Pages.Init
  const restoresFromVault = initInfo.fromVault && screen === Pages.Init
  const page = isIAB
    ? Pages.InAppBrowser
    : operatorBlocksBoot || (jsCapabilitiesChecked && !isCapable)
      ? Pages.Unavailable
      : isDevAutoInitializing || !(bootReady || isNewUser)
        ? Pages.Loading
        : showReturningHome || receiveUnavailable
          ? Pages.Wallet
          : authState === 'locked' && !operatorReady
            ? Pages.Loading
            : shouldHoldOnLoading
              ? Pages.Loading
              : shouldShowUnlock
                ? Pages.Unlock
                : onboardingIsMoot
                  ? Pages.Wallet
                  : restoresFromVault
                    ? Pages.InitRestore
                    : screen

  // Boot animation: persists on Loading, then flies to the LogoIcon position when
  // Wallet is reached. For any other destination (Unlock, Init, etc.), exits with fly-up.
  // Skip in dev with VITE_DEV_NSEC/MNEMONIC — the fast auto-init races with the animation.
  useEffect(() => {
    if (import.meta.env.DEV && (import.meta.env.VITE_DEV_NSEC || import.meta.env.VITE_DEV_MNEMONIC)) return

    if (page === Pages.Loading && !bootAnimActive) {
      setBootAnimDone(false)
      setBootExitMode('fly-up')
      updateBootAnim(true)
      return
    }

    if (!bootAnimActive || bootAnimDone) return

    if (page === Pages.Wallet) {
      setBootExitMode('fly-to-target')
      setBootAnimDone(true)
      return
    }

    if (page !== Pages.Loading) {
      setBootExitMode('fly-up')
      setBootAnimDone(true)
    }
  }, [page, bootAnimActive, bootAnimDone, hasDevAutoInit])

  const handleBootAnimComplete = useCallback(() => {
    updateBootAnim(false)
  }, [updateBootAnim])

  const comp =
    page === Pages.Loading ? (
      loadError ? (
        <BootError />
      ) : hasDevAutoInit ? (
        <LoadingLogo text={loadingStatus} />
      ) : null
    ) : wallet.signer && CASH_PAGES.has(page) ? (
      <CashUnavailable />
    ) : (
      pageComponent(page)
    )

  const usesDesktopWalletShell = DESKTOP_WALLET_PAGES.has(page)
  const isDesktopRoot =
    page === Pages.Wallet || page === Pages.Activity || (page === Pages.Settings && option === SettingsOptions.Menu)
  const animatedPage = (
    <PageAnimWrapper animated={shouldAnimatePage} direction={effectiveDirection}>
      <PageTransition key={String(page)} direction={direction} pageKey={String(page)}>
        {comp}
      </PageTransition>
    </PageAnimWrapper>
  )

  return (
    <div className='page' data-testid='app'>
      {usesDesktopWalletShell ? (
        <>
          <DesktopWalletShell page={page} logoVisible={!bootAnimActive} />
          <main
            className={
              isDesktopRoot
                ? 'desktop-wallet-main desktop-wallet-main--root'
                : 'desktop-wallet-main desktop-wallet-main--panel'
            }
          >
            {animatedPage}
          </main>
        </>
      ) : (
        animatedPage
      )}
      {bootAnimActive ? (
        loadError ? (
          <BootError />
        ) : (
          <LoadingLogo
            text={loadingStatus}
            exitMode={bootExitMode}
            done={bootAnimDone}
            onExitComplete={handleBootAnimComplete}
          />
        )
      ) : null}
    </div>
  )
}
