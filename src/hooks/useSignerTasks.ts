import { useContext, useEffect, useState, useSyncExternalStore } from 'react'
import { WalletContext } from '../providers/wallet'
import { SwapsContext } from '../providers/swaps'
import { canJoinBatchSwap, type SignerLink, type SignerTask } from '../lib/signers/types'
import { consoleError } from '../lib/logs'

export function useSignerTasks(link: SignerLink, receiveId?: string) {
  const { svcWallet, vtxos, reloadWallet } = useContext(WalletContext)
  const { signerClient } = useContext(SwapsContext)
  const { waiting, transport } = useSyncExternalStore(link.subscribe, link.getSnapshot)
  const [work, setWork] = useState<{
    link: SignerLink
    wallet: typeof svcWallet
    canSettle: boolean
    client: typeof signerClient
    id?: string
    tasks: SignerTask[]
  }>()
  const [attempt, setAttempt] = useState(0)
  const canSettle = canJoinBatchSwap(link.driver, transport)
  useEffect(() => {
    if (!svcWallet || !('deferPendingTxRecovery' in svcWallet) || (receiveId && !signerClient)) return
    let stale = false
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const { listSignerTasks, findSwapWork } = await import('../lib/signers/tasks')
        if (stale || svcWallet.closing) return
        const receive = receiveId && signerClient ? await findSwapWork(svcWallet, signerClient, receiveId) : undefined
        const tasks = receiveId ? (receive ? [receive] : []) : await listSignerTasks(svcWallet, signerClient, canSettle)
        if (!stale) setWork({ link, wallet: svcWallet, canSettle, client: signerClient, id: receiveId, tasks })
      } catch (error) {
        consoleError(error, 'Unable to check pending payments')
      } finally {
        if (!stale && !svcWallet.closing) timer = setTimeout(refresh, receiveId ? 5_000 : 30_000)
      }
    }
    void refresh()
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [link, svcWallet, signerClient, receiveId, vtxos, waiting, canSettle, attempt])

  const onFinished = () => {
    setAttempt((previous) => previous + 1)
    reloadWallet().catch(consoleError)
  }
  const tasks =
    work?.link === link &&
    work.wallet === svcWallet &&
    work.canSettle === canSettle &&
    work.client === signerClient &&
    work.id === receiveId
      ? work.tasks
      : []
  return { tasks, onFinished }
}
