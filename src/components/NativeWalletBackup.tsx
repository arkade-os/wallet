import { useContext } from 'react'
import { WalletContext } from '../providers/wallet'
import { SwapsContext } from '../providers/swaps'
import { useTranslation } from '../providers/language'
import NativeStateBackup from './NativeStateBackup'
import { toast } from './Toast'

export default function NativeWalletBackup() {
  const { wallet, lockWallet } = useContext(WalletContext)
  const { pauseForBackup } = useContext(SwapsContext)
  const { t } = useTranslation()
  const prepare = async () => {
    if (wallet.lockedByBiometrics || wallet.passkeyPrf) throw new Error(t('nativeBackup.needsPassword'))
    await pauseForBackup()
    await lockWallet()
  }
  return (
    <NativeStateBackup
      mode='export'
      beforeExport={prepare}
      onExported={() => toast.success(t('nativeBackup.savedUnlock'))}
      onError={(message) => toast.error(message)}
    />
  )
}
