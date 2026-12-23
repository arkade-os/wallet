import { useEffect, useState, type ReactNode } from 'react'
import { extractError } from '../lib/error'
import { isNativeHost } from '../lib/nativeBridge'
import { discardNativeStateRestore, hasPendingNativeStateRestore } from '../lib/nativeStateBackup'
import { initializeSecretStore } from '../lib/secretStore'
import { readWalletFromStorage } from '../lib/storage'
import { needsExternalSigner } from '../lib/wallet'
import { LanguageProvider, useTranslation } from '../providers/language'
import Button from './Button'
import ErrorMessage from './Error'
import FlexCol from './FlexCol'
import NativeRecoveryShell from './NativeRecoveryShell'
import NativeStateBackup from './NativeStateBackup'
import SheetModal from './SheetModal'
import { DrawerDescription, DrawerTitle } from './ui/drawer'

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
        <EraseButton
          label={t('nativeBackup.discard')}
          title={t('nativeBackup.discardTitle')}
          hint={t('nativeBackup.discardHint')}
          erase={discardNativeStateRestore}
          onErased={retry}
        />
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
      {/* A screen without a role is announced by its heading. */}
      <h1 ref={role ? undefined : focusHeading} tabIndex={-1} className='text-xl font-semibold outline-none'>
        {title}
      </h1>
      {children}
    </main>
  )
}

const focusHeading = (heading: HTMLElement | null) => heading?.focus()

type EraseProps = { label: string; title: string; hint: string; erase: () => Promise<void>; onErased: () => void }

/** Erases only after a second button, in a sheet that says what is lost. */
function EraseButton({ label, title, hint, erase, onErased }: EraseProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const close = () => {
    if (busy) return
    setOpen(false)
    setError('')
  }
  const confirm = async () => {
    setError('')
    setBusy(true)
    try {
      await erase()
      onErased()
    } catch (error) {
      setError(extractError(error))
      setBusy(false)
    }
  }

  return (
    <>
      <Button label={label} secondary onClick={() => setOpen(true)} />
      <SheetModal isOpen={open} onClose={close}>
        <FlexCol gap='1rem'>
          <DrawerTitle>{title}</DrawerTitle>
          <DrawerDescription>{hint}</DrawerDescription>
          <ErrorMessage error={Boolean(error)} text={error} />
          <Button label={label} red loading={busy} disabled={busy} onClick={confirm} />
          <Button label={t('common.cancel')} secondary disabled={busy} onClick={close} />
        </FlexCol>
      </SheetModal>
    </>
  )
}
