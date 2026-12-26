import { useContext, useSyncExternalStore } from 'react'
import { canJoinBatchSwap, SignerError } from '../lib/signers/types'
import { WalletContext } from '../providers/wallet'
import { useTranslation } from '../providers/language'

const noSubscription = () => () => {}

export function useSignerPayment() {
  const { signerLink: link, wallet, svcWallet, vtxos } = useContext(WalletContext)
  const { t } = useTranslation()
  const hardware = Boolean(wallet?.signer || link)
  const maySettle = () => !hardware || Boolean(link && canJoinBatchSwap(link.driver, link.getSnapshot().transport))
  const canSettle = useSyncExternalStore(link?.subscribe ?? noSubscription, maySettle)
  const checkAmount = link?.driver.signs === 'digest' ? t('signer.checkAmount') : ''

  const quoteWarning = (expiresAt?: number) => {
    if (!hardware) return ''
    // Two signatures per coin. Until the firm quote arrives we can only give an upper estimate.
    const seconds = 3 * (vtxos?.spendable?.length ?? 0)
    return seconds && (!expiresAt || seconds > expiresAt - Date.now() / 1000) ? t('signer.quoteTime', { seconds }) : ''
  }

  const run = async <T>(title: string, action: () => Promise<T>, options?: { swaps?: boolean; batch?: boolean }) => {
    if (!hardware) return action()
    if (!link) throw new SignerError('absent')
    const foreground = svcWallet && 'deferPendingTxRecovery' in svcWallet ? svcWallet : undefined
    if (foreground?.hasDeferredPendingTxRecovery) throw new SignerError('failed', t('signer.taskSendText'))
    return link.run(
      title,
      async () => {
        if (options?.batch && !maySettle()) throw new SignerError('unsupported')
        if (await foreground?.deferPendingTxRecovery()) {
          throw new SignerError('failed', t('signer.taskSendText'))
        }
        return action()
      },
      { swaps: options?.swaps },
    )
  }

  return { hardware, canSettle, maySettle, checkAmount, quoteWarning, run }
}
