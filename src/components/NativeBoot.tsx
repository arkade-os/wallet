import { useEffect, useState, type ReactNode } from 'react'
import { isNativeHost } from '../lib/nativeBridge'
import { hasPendingNativeStateRestore } from '../lib/nativeStateBackup'
import { initializeSecretStore } from '../lib/secretStore'
import { readWalletFromStorage } from '../lib/storage'
import { needsExternalSigner } from '../lib/wallet'
import { LanguageProvider } from '../providers/language'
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
      {stage === 'opening' ? (
        <Notice role='status' title='Opening secure storage'>
          <Button label='Checking…' disabled onClick={() => {}} />
        </Notice>
      ) : stage === 'unsupported' ? (
        <Notice role='alert' title='This build does not support the stored wallet'>
          <p>Open a build that supports this wallet to continue. Your wallet data is preserved.</p>
        </Notice>
      ) : stage === 'unavailable' ? (
        <Notice role='alert' title='Wallet storage unavailable'>
          <p>Unlock your device’s secure storage or desktop keyring, then retry.</p>
          <p>Your wallet data is preserved.</p>
          <Button label='Retry' onClick={() => setStage('opening')} />
        </Notice>
      ) : (
        <NativeRecoveryShell>
          <Notice title='Finish restoring your wallet'>
            <p>Select the same encrypted backup to complete the interrupted restore.</p>
            <NativeStateBackup mode='import' />
          </Notice>
        </NativeRecoveryShell>
      )}
    </LanguageProvider>
  )
}

function Notice({ children, role, title }: { children: ReactNode; role?: 'alert' | 'status'; title: string }) {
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
