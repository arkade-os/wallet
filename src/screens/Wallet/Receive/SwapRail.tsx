import { useContext, useState } from 'react'
import { WalletContext } from '../../../providers/wallet'
import { FlowContext } from '../../../providers/flow'
import { useSignerTasks } from '../../../hooks/useSignerTasks'
import { signerErrorText } from '../../../lib/signers/errorText'
import type { SignerLink } from '../../../lib/signers/types'
import { prettyDate } from '../../../lib/format'
import Button from '../../../components/Button'
import ErrorMessage from '../../../components/Error'
import FlexCol from '../../../components/FlexCol'
import { TextSecondary } from '../../../components/Text'
import type { SwapRail } from '../../../lib/receive/swapRail'
import { useTranslation } from '../../../providers/language'

function ClaimPayment({ link, id }: { link: SignerLink; id: string }) {
  const { tasks, onFinished } = useSignerTasks(link, id)
  const { language, t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const task = tasks[0]
  if (!task?.deadline) return null
  const claim = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await link.run(t('signer.taskSwaps'), task.run, { swaps: true })
    } catch (cause) {
      setError(signerErrorText(cause))
    } finally {
      setBusy(false)
      onFinished()
    }
  }
  return (
    <div role='status' className='flex flex-col gap-2 text-center'>
      <p>{t('signer.paymentArrived')}</p>
      <p>{t('signer.taskDeadline', { date: prettyDate(task.deadline, language) })}</p>
      {error ? <ErrorMessage error text={error} /> : null}
      <Button label={t('signer.signNow')} loading={busy} onClick={claim} />
    </div>
  )
}

export default function SwapRailStatus({ rail }: { rail: SwapRail }) {
  const { t } = useTranslation()
  const { signerLink } = useContext(WalletContext)
  const { recvInfo } = useContext(FlowContext)
  const receiveId = recvInfo.pendingLnReceive?.id
  // The background claimant cannot ask for a card. Its refusal is the reason for the prompt below.
  const waitingForCard =
    signerLink && (rail.claimError === t('signer.errorRefused') || rail.claimError === t('signer.errorCancelled'))
  return (
    <>
      {/* Two different things, told apart. "No solver" leaves the ark
          and on-chain addresses working and is worth no more than a
          grey line; a payment that was paid and then lost, or a claim
          that keeps failing, is not. */}
      {signerLink && receiveId && !rail.lost ? <ClaimPayment key={receiveId} link={signerLink} id={receiveId} /> : null}
      {rail.lost ? (
        <ErrorMessage error text={t('receive.lightningPaymentLost')} />
      ) : rail.claimError && !waitingForCard ? (
        <ErrorMessage error text={t('receive.claimFailed', { error: rail.claimError })} />
      ) : null}
      {rail.error ? (
        <FlexCol gap='0.25rem' centered>
          <TextSecondary>
            {rail.noDriver
              ? t('receive.lightningUnavailable', { error: t('receive.noLightningSolver') })
              : t('receive.lightningUnavailable', { error: rail.error })}
          </TextSecondary>
          {rail.retryable ? <Button label={t('common.tryAgain')} onClick={rail.retry} secondary /> : null}
        </FlexCol>
      ) : null}
    </>
  )
}
