import { useEffect, useState, type ReactNode } from 'react'
import { isNativeHost } from '../lib/nativeBridge'
import { hasPendingNativeStateRestore } from '../lib/nativeStateBackup'
import { initializeSecretStore } from '../lib/secretStore'
import { readWalletFromStorage } from '../lib/storage'
import { needsExternalSigner } from '../lib/wallet'
import { LanguageProvider, useTranslation } from '../providers/language'
import Button from './Button'
import NativeRecoveryShell from './NativeRecoveryShell'
import NativeStateBackup from './NativeStateBackup'

type Stage = 'opening' | 'unavailable' | 'unsupported' | 'restoring' | 'ready'

const firstStage = (): Stage => {
  if (!isNativeHost()) return 'ready'
  return needsExternalSigner(readWalletFromStorage()) ? 'unsupported' : 'opening'
}

/** Opens the operating system's credential vault before any provider reads the stored wallet. */
export default function NativeBoot({ children }: { children: ReactNode }) {
  const [stage, setStage] = useState(firstStage)

  useEffect(() => {
    if (stage !== 'opening') return
    let active = true
    initializeSecretStore()
      .then((): Stage => (hasPendingNativeStateRestore() ? 'restoring' : 'ready'))
      .catch((): Stage => 'unavailable')
      .then((next) => {
        if (active) setStage(next)
      })
    return () => {
      active = false
    }
  }, [stage])

  if (stage === 'ready') return <>{children}</>

  return (
    <LanguageProvider>
      <BootScreen stage={stage} retry={() => setStage('opening')} />
    </LanguageProvider>
  )
}

function BootScreen({ stage, retry }: { stage: Exclude<Stage, 'ready'>; retry: () => void }) {
  const { t } = useTranslation()
  if (stage === 'opening') return <Notice role='status' title={t('native.openingStorage')} />
  if (stage === 'unsupported')
    return (
      <Notice role='alert' title={t('native.walletUnsupported')}>
        <p>{t('native.walletUnsupportedHint')}</p>
      </Notice>
    )
  if (stage === 'unavailable')
    return (
      <Notice role='alert' title={t('native.storageUnavailable')}>
        <p>{t('native.storageUnavailableHint')}</p>
        <Button label={t('common.tryAgain')} onClick={retry} />
      </Notice>
    )
  return (
    <NativeRecoveryShell>
      <Notice title={t('nativeBackup.finishRestore')}>
        <p>{t('nativeBackup.finishRestoreHint')}</p>
        <NativeStateBackup mode='import' />
      </Notice>
    </NativeRecoveryShell>
  )
}

function Notice({ children, role, title }: { children?: ReactNode; role?: 'alert' | 'status'; title: string }) {
  return (
    <main
      role={role}
      aria-busy={role === 'status' || undefined}
      className='flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center'
    >
      <h1 className='text-xl font-semibold'>{title}</h1>
      {children}
    </main>
  )
}
