import { useContext } from 'react'
import { WalletContext } from '../providers/wallet'
import { SwapsContext } from '../providers/swaps'
import { useTranslation } from '../providers/language'
import { exportNativeStateBackup } from '../lib/nativeStateBackup'
import NativeStateBackup from './NativeStateBackup'

export default function NativeWalletBackup() {
  const { wallet, suspendWallet } = useContext(WalletContext)
  const { pauseForBackup } = useContext(SwapsContext)
  const { t } = useTranslation()
  const exportState = async (password: string) => {
    if (wallet.lockedByBiometrics || wallet.passkeyPrf) throw new Error(t('nativeBackup.needsPassword'))
    const resumePayments = await pauseForBackup()
    try {
      await suspendWallet(() => exportNativeStateBackup(password))
    } finally {
      resumePayments()
    }
  }
  return <NativeStateBackup mode='export' exportState={exportState} />
}
