import { lazy, ReactElement, Suspense, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { PasskeyCancelled, PrfUnavailable, type NetworkName, type ServiceWorkerWalletMode } from '@arkade-os/sdk'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import { NavigationContext, Pages } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'
import { operatorErrorText } from '../../lib/operator'
import ErrorMessage from '../../components/Error'
import { FlowContext } from '../../providers/flow'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import Text from '../../components/Text'
import FlexCol from '../../components/FlexCol'
import SheetModal from '../../components/SheetModal'
import { defaultPassword, isMainnet } from '../../lib/constants'
import { isBiometricsSupported } from '../../lib/biometrics'
import { createPasskeyWallet, loginWithPasskey, PasskeyNotConfirmed, type PasskeyWallet } from '../../lib/passkey'
import { consoleError } from '../../lib/logs'
import { OnboardStaggerChild } from '../../components/OnboardLoadIn'
import { motion } from 'framer-motion'
import { onboardStaggerContainer, EASE_OUT_QUINT_TUPLE } from '../../lib/animations'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import OnboardingLogo from '../../components/OnboardingLogo'
import LoadingLogo from '../../components/LoadingLogo'
import PixelSunrise from '../../components/PixelSunrise'
import SmallLogo from '../../components/SmallLogo'
import BoltOutlineIcon from '../../icons/BoltOutline'
import GlobeOutlineIcon from '../../icons/GlobeOutline'
import ShieldCheckOutlineIcon from '../../icons/ShieldCheckOutline'
import { WalletContext } from '../../providers/wallet'
import { DevModeContext } from '../../providers/devMode'
import Toggle from '../../components/Toggle'
import { useTranslation } from '../../providers/language'
import { isNativeHost } from '../../lib/nativeBridge'
import { useSignerOffers } from '../../hooks/useSignerOffers'

const ConnectSigner = lazy(() => import('../../components/signers/ConnectSigner'))

function ConnectButton({ network, onClick }: { network: NetworkName; onClick: () => void }) {
  const { t } = useTranslation()
  const { offers } = useSignerOffers(network)
  return offers?.length ? <Button label={t('signer.connect')} onClick={onClick} secondary /> : null
}

function BulletPoint({ icon, text }: { icon: ReactElement; text: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', padding: '0.5rem 0' }}>
      <div
        style={{
          width: 40,
          height: 40,
          borderRadius: '50%',
          background: 'var(--bullet-icon-bg)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          color: 'var(--logo-color)',
        }}
      >
        {icon}
      </div>
      <Text color='neutral-800' thin wrap>
        {text}
      </Text>
    </div>
  )
}

export default function Init() {
  const { operatorInfo } = useContext(OperatorContext)
  const { setInitInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { authState, wallet, initWallet } = useContext(WalletContext)
  const { devMode, handleTap } = useContext(DevModeContext)

  const prefersReduced = useReducedMotion()
  const { t } = useTranslation()
  const [error, setError] = useState(false)
  const [showPasskeyUI, setShowPasskeyUI] = useState(false)
  const [showCreateOptions, setShowCreateOptions] = useState(false)
  const [signerNetwork, setSignerNetwork] = useState<NetworkName>()
  const [passkeyError, setPasskeyError] = useState('')
  const [passkeyStep, setPasskeyStep] = useState<'intro' | 'waiting' | PasskeyWallet | null>(null)
  const [hdRotation, setHdRotation] = useState(false)
  const [contentReady, setContentReady] = useState(prefersReduced)
  const [sunriseVisible, setSunriseVisible] = useState(prefersReduced)
  const logoTargetRef = useRef<HTMLDivElement>(null)
  const passkeyAttempt = useRef(0)

  // A passkey result that lands after another setup started, or after Init unmounted, belongs to an abandoned
  // attempt; Connect's PRF branch drops any stored secret, so acting on it could delete that setup's words.
  // Closing the options sheet does not count: a drawer that closes under the OS prompt would drop a real login.
  const abandonPasskeyAttempt = () => {
    passkeyAttempt.current += 1
  }
  useEffect(() => abandonPasskeyAttempt, [])

  const handleFlyStart = useCallback(() => {
    setSunriseVisible(true)
  }, [])

  const operatorReady = !!operatorInfo.signerPubkey || operatorInfo.unreachable
  const network = operatorInfo.network as NetworkName

  useEffect(() => {
    if (wallet.pubkey && authState === 'authenticated') navigate(Pages.Wallet)
  }, [wallet.pubkey, authState])

  useEffect(() => {
    setError(operatorInfo.unreachable)
  }, [operatorInfo.unreachable])

  const createWallet = (mode: ServiceWorkerWalletMode) => {
    abandonPasskeyAttempt()
    const mnemonic = generateMnemonic(wordlist)
    setInitInfo({ mnemonic, password: defaultPassword, restoring: false, walletMode: mode })
    navigate(Pages.InitConnect)
  }

  const handleNewWallet = () => {
    if (devMode) return setShowCreateOptions(true)
    createWallet('static')
  }

  const handleOldWallet = () => {
    abandonPasskeyAttempt()
    navigate(Pages.InitRestore)
  }

  const passkeyFailure = (err: unknown) => {
    if (err instanceof PasskeyNotConfirmed) return setPasskeyError(t('init.passkeyNotUsed', { name: err.passkeyName }))
    if (err instanceof PasskeyCancelled) return
    consoleError(err, 'passkey wallet failed')
    setPasskeyError(err instanceof PrfUnavailable ? t('init.passkeyHasNoWords') : t('init.passkeyFailed'))
  }

  const finishPasskeyWallet = (made: PasskeyWallet) => {
    const { passkeyId, passkeyRpId } = made
    if (made.prf) {
      setInitInfo({
        mnemonic: made.mnemonic,
        passkeyPrf: true,
        restoring: false,
        walletMode: 'static',
        passkeyUnlock: { passkeyPrf: true, passkeyId, passkeyRpId, lockedByBiometrics: false },
      })
    } else {
      setInitInfo({
        mnemonic: made.mnemonic,
        password: made.password,
        restoring: false,
        walletMode: 'static',
        passkeyUnlock: { lockedByBiometrics: true, passkeyId, passkeyRpId },
      })
    }
    navigate(Pages.InitConnect)
  }

  const handlePasskeyWallet = async () => {
    setPasskeyError('')
    setPasskeyStep('waiting')
    const attempt = ++passkeyAttempt.current
    try {
      const made = await createPasskeyWallet(isMainnet(operatorInfo.network))
      if (attempt !== passkeyAttempt.current) return
      if (made.prf) return finishPasskeyWallet(made)
      // Never fall back silently: this passkey can't restore the wallet anywhere else.
      setPasskeyStep(made)
    } catch (err) {
      if (attempt !== passkeyAttempt.current) return
      setPasskeyStep(null)
      passkeyFailure(err)
    }
  }

  const declinePasskeyFallback = (made: PasskeyWallet) => {
    setPasskeyStep(null)
    setPasskeyError(t('init.passkeyNotUsed', { name: made.passkeyName }))
  }
  const fallbackWallet = typeof passkeyStep === 'object' ? passkeyStep : null

  const handlePasskeyLogin = async () => {
    setPasskeyError('')
    const attempt = ++passkeyAttempt.current
    try {
      const found = await loginWithPasskey(isMainnet(operatorInfo.network))
      if (attempt !== passkeyAttempt.current) return
      const { passkeyId, passkeyRpId } = found
      setInitInfo({
        mnemonic: found.mnemonic,
        passkeyPrf: true,
        restoring: true,
        walletMode: 'static',
        passkeyUnlock: { passkeyPrf: true, passkeyId, passkeyRpId, lockedByBiometrics: false },
      })
      navigate(Pages.InitConnect)
    } catch (err) {
      if (attempt !== passkeyAttempt.current) return
      passkeyFailure(err)
    }
  }

  const handleLogoComplete = useCallback(() => {
    setContentReady(true)
  }, [])

  if (signerNetwork) {
    return (
      <Suspense fallback={<LoadingLogo />}>
        <ConnectSigner
          network={signerNetwork}
          onClose={() => setSignerNetwork(undefined)}
          onConnected={({ record, link, restoring }) => initWallet({ signer: record, link, restoring })}
        />
      </Suspense>
    )
  }

  const titleStyle = {
    margin: 0,
    fontFamily: 'var(--heading-font)',
    fontSize: '24px',
    fontWeight: 500,
    letterSpacing: '-0.5px',
    lineHeight: '1.2',
  }

  const linkStyle = {
    textDecoration: 'none',
    paddingTop: '1rem',
    cursor: 'pointer',
  }

  return (
    <>
      <OnboardingLogo
        targetRef={logoTargetRef}
        onComplete={handleLogoComplete}
        onFlyStart={handleFlyStart}
        reducedMotion={prefersReduced}
      />
      <PixelSunrise show={sunriseVisible} reducedMotion={prefersReduced} />
      <Content>
        <Padded>
          <FlexCol between>
            <div
              style={{
                width: '100%',
                display: 'flex',
                flexDirection: 'column',
                flex: 1,
                justifyContent: 'flex-end',
                paddingBottom: 40,
                gap: '1.5rem',
              }}
            >
              <ErrorMessage text={passkeyError} error={Boolean(passkeyError)} />
              {/* Logo + title stacked — logo optically centered with bullet icons */}
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.75rem',
                }}
              >
                <div
                  ref={logoTargetRef}
                  style={{
                    width: 40,
                    height: 28,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  {contentReady ? <SmallLogo /> : null}
                </div>
                <motion.div
                  initial={prefersReduced ? false : { opacity: 0, y: 6 }}
                  animate={
                    contentReady && !prefersReduced
                      ? { opacity: 1, y: 0 }
                      : prefersReduced && contentReady
                        ? { opacity: 1 }
                        : { opacity: 0, y: 6 }
                  }
                  transition={{ duration: 0.3, ease: EASE_OUT_QUINT_TUPLE }}
                >
                  {/* Triple-tap the welcome heading to toggle devMode (hidden gesture) */}
                  <h1
                    onClick={handleTap}
                    data-testid='onboarding-devmode-tap'
                    style={{ ...titleStyle, paddingLeft: 4, cursor: 'default' }}
                  >
                    {t('browser.welcome')}
                  </h1>
                </motion.div>
              </div>

              {/* Bullet points + error — always in DOM for stable layout, animated in when ready */}
              <motion.div
                variants={prefersReduced ? undefined : onboardStaggerContainer}
                initial={prefersReduced ? false : 'initial'}
                animate={
                  contentReady ? (prefersReduced ? undefined : 'animate') : prefersReduced ? undefined : 'initial'
                }
                exit={
                  prefersReduced
                    ? undefined
                    : { opacity: 0, transition: { duration: 0.15, ease: EASE_OUT_QUINT_TUPLE } }
                }
                style={{ width: '100%', visibility: contentReady ? 'visible' : 'hidden' }}
              >
                <OnboardStaggerChild>
                  <BulletPoint icon={<BoltOutlineIcon />} text={t('init.tagline1')} />
                </OnboardStaggerChild>
                <OnboardStaggerChild>
                  <BulletPoint icon={<GlobeOutlineIcon />} text={t('init.tagline2')} />
                </OnboardStaggerChild>
                <OnboardStaggerChild>
                  <BulletPoint icon={<ShieldCheckOutlineIcon />} text={t('init.tagline3')} />
                </OnboardStaggerChild>

                <OnboardStaggerChild>
                  <ErrorMessage
                    error={error}
                    text={operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))}
                  />
                </OnboardStaggerChild>
              </motion.div>
            </div>
          </FlexCol>
        </Padded>
      </Content>
      {isBiometricsSupported() && showPasskeyUI ? (
        <ButtonsOnBottom>
          <Button
            disabled={error || !operatorReady}
            onClick={() => setPasskeyStep('intro')}
            label={t('init.createWithPasskey')}
          />
          <Button disabled={error} onClick={handlePasskeyLogin} label={t('init.logInWithPasskey')} secondary />
          <div style={{ padding: '1rem 0' }}>
            <Text centered color='neutral-500'>
              <a
                tabIndex={0}
                role='button'
                style={linkStyle}
                onClick={() => {
                  setPasskeyError('')
                  setShowPasskeyUI(false)
                }}
                onKeyDown={(e) => e.key === 'Enter' && setShowPasskeyUI(false)}
              >
                {t('init.orUseAMnemonic')}
              </a>
            </Text>
          </div>
        </ButtonsOnBottom>
      ) : (
        <ButtonsOnBottom>
          <Button disabled={error || !operatorReady} onClick={handleNewWallet} label={t('init.createWallet')} />
          <Button disabled={error} onClick={handleOldWallet} label={t('init.restoreWallet')} secondary />
          {isNativeHost() && operatorInfo.signerPubkey && !operatorInfo.unreachable ? (
            <ConnectButton
              key={network}
              network={network}
              onClick={() => {
                abandonPasskeyAttempt()
                setSignerNetwork(network)
              }}
            />
          ) : null}
          {isBiometricsSupported() ? (
            <div style={{ padding: '1rem 0' }}>
              <Text centered color='neutral-500'>
                <a
                  tabIndex={0}
                  role='button'
                  style={linkStyle}
                  onClick={() => {
                    setPasskeyError('')
                    setShowPasskeyUI(true)
                  }}
                  onKeyDown={(e) => e.key === 'Enter' && setShowPasskeyUI(true)}
                >
                  {t('init.orUseAPasskey')}
                </a>
              </Text>
            </div>
          ) : null}
        </ButtonsOnBottom>
      )}
      <SheetModal
        isOpen={passkeyStep === 'intro' || passkeyStep === 'waiting'}
        onClose={() => passkeyStep === 'intro' && setPasskeyStep(null)}
      >
        <FlexCol gap='1rem'>
          <Text>{t('init.createWithPasskey')}</Text>
          <Text color='neutral-800' thin wrap>
            {passkeyStep === 'waiting' ? t('init.waitingForPasskey') : t('init.passkeyIntro')}
          </Text>
          <Button loading={passkeyStep === 'waiting'} onClick={handlePasskeyWallet} label={t('init.createPasskey')} />
        </FlexCol>
      </SheetModal>
      <SheetModal isOpen={!!fallbackWallet} onClose={() => fallbackWallet && declinePasskeyFallback(fallbackWallet)}>
        {fallbackWallet ? (
          <FlexCol gap='1rem'>
            <Text wrap>{t('init.passkeyNoKeysTitle')}</Text>
            <Text color='neutral-800' thin wrap>
              {t('init.passkeyNoKeys')}
            </Text>
            <Button onClick={() => finishPasskeyWallet(fallbackWallet)} label={t('init.continueWithPasskey')} />
            <Button onClick={() => declinePasskeyFallback(fallbackWallet)} label={t('common.cancel')} secondary />
          </FlexCol>
        ) : null}
      </SheetModal>
      <SheetModal isOpen={showCreateOptions} onClose={() => setShowCreateOptions(false)}>
        <FlexCol gap='1rem'>
          <Text>{t('init.createWallet')}</Text>
          <Toggle
            checked={hdRotation}
            onClick={() => setHdRotation((v) => !v)}
            text={t('init.rotateReceiveAddresses')}
            subtext={t('init.rotateReceiveSubtext')}
            testId='toggle-hd-rotation'
          />
          <Button label={t('init.createWallet')} onClick={() => createWallet(hdRotation ? 'hd' : 'static')} />
        </FlexCol>
      </SheetModal>
    </>
  )
}
