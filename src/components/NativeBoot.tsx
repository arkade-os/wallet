import { useEffect, useRef, useState, type ReactNode } from 'react'
import { extractError } from '../lib/error'
import { isNativeHost } from '../lib/nativeBridge'
import { discardNativeStateRestore, eraseNativeState, hasPendingNativeStateRestore } from '../lib/nativeStateBackup'
import { hasStoredSecret, initializeSecretStore, VaultKeyLost } from '../lib/secretStore'
import { readWalletFromStorage } from '../lib/storage'
import { needsExternalSigner, unsupportedSigner } from '../lib/wallet'
import { type InitInfo, VaultRestoreContext } from '../providers/flow'
import { LanguageProvider, useTranslation } from '../providers/language'
import Button from './Button'
import ErrorMessage from './Error'
import FlexCol from './FlexCol'
import NativeRecoveryShell from './NativeRecoveryShell'
import NativeStateBackup from './NativeStateBackup'
import OpenStoredWallet from './OpenStoredWallet'
import SheetModal from './SheetModal'
import { DrawerDescription, DrawerTitle } from './ui/drawer'

type Stage = 'opening' | 'unavailable' | 'unsupported' | 'restoring' | 'leftover' | 'lost' | 'ready'

const firstStage = (): Stage => {
  if (!isNativeHost()) return 'ready'
  return unsupportedSigner(readWalletFromStorage()) ? 'unsupported' : 'opening'
}

async function nextStage(): Promise<Stage> {
  try {
    await initializeSecretStore()
  } catch (error) {
    return error instanceof VaultKeyLost ? 'lost' : 'unavailable'
  }
  if (hasPendingNativeStateRestore()) return 'restoring'
  // The vault can outlive the rest of the app: iOS keeps its items when the app is removed.
  const saved = readWalletFromStorage()
  if (saved?.pubkey && !needsExternalSigner(saved) && !hasStoredSecret()) return 'lost'
  return hasStoredSecret() && !saved?.pubkey ? 'leftover' : 'ready'
}

/** Opens the operating system's credential vault before any provider reads the stored wallet. */
export default function NativeBoot({ children }: { children: ReactNode }) {
  const [stage, setStage] = useState(firstStage)
  const vault = useRef<InitInfo>()

  useEffect(() => {
    if (isNativeHost()) void navigator.storage?.persist?.().catch(() => undefined)
  }, [])

  useEffect(() => {
    if (stage !== 'opening') return
    let active = true
    nextStage().then((next) => {
      if (active) setStage(next)
    })
    return () => {
      active = false
    }
  }, [stage])

  if (stage === 'ready') return <VaultRestoreContext.Provider value={vault}>{children}</VaultRestoreContext.Provider>

  const openStored = (secret: InitInfo) => {
    vault.current = secret
    setStage('ready')
  }

  return (
    <LanguageProvider>
      <BootScreen stage={stage} retry={() => setStage('opening')} openStored={openStored} />
    </LanguageProvider>
  )
}

function BootScreen({
  stage,
  retry,
  openStored,
}: {
  stage: Exclude<Stage, 'ready'>
  retry: () => void
  openStored: (secret: InitInfo) => void
}) {
  const { t } = useTranslation()
  if (stage === 'opening') return <Opening />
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
  if (stage === 'lost')
    return (
      <NativeRecoveryShell>
        <Notice title={t('native.keyLost')}>
          <p>{t('native.keyLostHint')}</p>
          <Button label={t('common.tryAgain')} onClick={retry} />
          <EraseButton
            label={t('native.removeKey')}
            title={t('native.removeKeyTitle')}
            hint={t('native.removeKeyHint')}
            erase={eraseNativeState}
            onErased={retry}
          />
        </Notice>
      </NativeRecoveryShell>
    )
  if (stage === 'leftover')
    return (
      <NativeRecoveryShell>
        <Notice title={t('native.keyFound')}>
          <p>{t('native.keyFoundHint')}</p>
          <OpenStoredWallet onOpened={openStored} />
          <NativeStateBackup mode='import' />
          <EraseButton
            label={t('native.removeKey')}
            title={t('native.removeKeyTitle')}
            hint={t('native.removeKeyHint')}
            erase={eraseNativeState}
            onErased={retry}
          />
        </Notice>
      </NativeRecoveryShell>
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

function Opening() {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 250)
    return () => clearTimeout(timer)
  }, [])
  return visible ? <Notice role='status' title={t('native.openingStorage')} /> : null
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
          <div role='alert'>
            <ErrorMessage error={Boolean(error)} text={error} />
          </div>
          <Button label={label} red loading={busy} disabled={busy} onClick={confirm} />
          <Button label={t('common.cancel')} secondary disabled={busy} onClick={close} />
        </FlexCol>
      </SheetModal>
    </>
  )
}
