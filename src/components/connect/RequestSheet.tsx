import { useContext, useMemo, useState } from 'react'
import { prettyTimeLeft } from '../../hooks/useTimeLeft'
import type { AppRequest, RequestPhase } from '../../lib/connect/types'
import { localizedAgo } from '../../lib/format'
import { ConfigContext } from '../../providers/config'
import { ConnectContext } from '../../providers/connect'
import { useTranslation } from '../../providers/language'
import Button from '../Button'
import { AppCard } from './AppName'
import PaymentView, { exactSats } from './PaymentView'
import Sheet, { SheetSection, TAP_TARGET } from './Sheet'
import SignatureView from './SignatureView'

interface RequestSheetProps {
  open: boolean
  request: AppRequest
  phase: RequestPhase
  /** Milliseconds until the request ends. */
  left: number
  onApprove: () => void
  onClose: () => void
  onPayments: () => void
}

/** One request, from the question to its result. The caller mounts it anew for each request. */
export default function RequestSheet({
  open,
  request,
  phase,
  left,
  onApprove,
  onClose,
  onPayments,
}: RequestSheetProps) {
  const { config } = useContext(ConfigContext)
  const { online } = useContext(ConnectContext)
  const { t } = useTranslation()
  // The first tap on a payment that may repeat an earlier one only opens the question about it
  const [repeating, setRepeating] = useState(false)
  // How much of what the user has to see never was on the screen. Unknown until the view has measured it.
  const [below, setBelow] = useState(Infinity)
  const late = useMemo(() => Date.now() > request.expiresAt, [phase])

  const payment = request.kind === 'payment' ? request : undefined
  const amount = payment ? exactSats(payment.amount) : ''
  const asking = phase === 'asking'
  const reachable = online.has(request.app.id)

  const words = (): [string, string] => {
    const nothing = payment ? t('connect.notSent') : t('connect.notSigned')
    switch (phase) {
      case 'working':
        return [payment ? t('connect.paying', { amount }) : t('connect.signing'), t('connect.canClose')]
      case 'paid':
        return [t('connect.paid', { amount }), late ? t('connect.paidLate') : t('connect.backToApp')]
      case 'signed':
        return [t('connect.signed'), t('connect.backToApp')]
      case 'unknown':
        return payment
          ? [t('connect.unknownTitle'), t('connect.unknownText')]
          : [t('connect.endedTitle'), t('connect.askAgain')]
      case 'not-sent':
        return [nothing, t('connect.askAgain')]
      case 'ended':
        return [t('connect.endedTitle'), `${nothing}. ${t('connect.askAgain')}`]
    }
    if (!payment) return [t('connect.signTitle'), t('connect.signText')]
    const { available, earlier, fee, problem } = payment
    if (problem === 'balance') {
      const needed = exactSats(payment.amount + fee)
      return [
        t('connect.balanceTitle'),
        config.showBalance
          ? t('connect.balanceText', { needed, available: exactSats(available) })
          : t('connect.balanceHidden', { needed }),
      ]
    }
    if (problem === 'limit') return [t('connect.limitTitle'), t('connect.limitText')]
    if (problem === 'operator') return [t('connect.operatorTitle'), t('connect.operatorText')]
    if (repeating && earlier) {
      return [
        t('connect.earlierTitle'),
        earlier.state === 'sent'
          ? t('connect.earlierPaid', { amount: exactSats(earlier.amount), ago: localizedAgo(earlier.createdAt, t) })
          : t('connect.earlierUnknown'),
      ]
    }
    return [t('connect.paymentTitle'), t('connect.paymentText')]
  }

  const footer = (ready: boolean) => {
    const button = { className: TAP_TARGET }
    if (!asking || payment?.problem) {
      const done = phase === 'paid' || phase === 'signed'
      return (
        <>
          {payment && phase === 'unknown' ? (
            <Button key='payments' {...button} label={t('connect.seePayments')} onClick={onPayments} />
          ) : null}
          <Button
            key='close'
            {...button}
            label={done ? t('connect.done') : t('common.close')}
            onClick={onClose}
            secondary={!done}
          />
        </>
      )
    }
    const disabled = !ready || !reachable || below > 0
    const hint = !reachable
      ? t('connect.offlineNotice')
      : !below || below === Infinity
        ? ''
        : payment
          ? t('connect.addressBelow')
          : t('connect.moreBelow', { count: below })
    const earlier = payment?.earlier
    const yes = repeating ? (
      <Button
        key='again'
        {...button}
        disabled={disabled}
        label={earlier?.state === 'sent' ? t('connect.payAgain') : t('connect.payAnyway')}
        onClick={onApprove}
        secondary
      />
    ) : (
      <Button
        key='approve'
        {...button}
        disabled={disabled}
        label={payment ? t('connect.pay', { amount }) : t('connect.sign')}
        onClick={earlier ? () => setRepeating(true) : onApprove}
      />
    )
    // In the second step it stands where "Pay" was, so it must not take the second half of a double tap
    const tooSoon = repeating && !ready
    const no = (
      <Button
        key='no'
        {...button}
        disabled={tooSoon}
        label={t('connect.decline')}
        onClick={onClose}
        secondary={!repeating}
      />
    )
    return (
      <>
        <p className='text-center text-muted-foreground tabular-nums'>
          <span role='timer'>{t('connect.endsIn', { time: prettyTimeLeft(left) })}</span>
        </p>
        {hint ? <p className='text-center'>{hint}</p> : null}
        {repeating ? [no, yes] : [yes, no]}
      </>
    )
  }

  const onBelow = (count: number) => setBelow((before) => Math.min(before, count))
  const [title, text] = words()

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={title}
      text={text}
      content={JSON.stringify([{ ...request, app: request.app.id }, phase, repeating, reachable])}
      footer={footer}
    >
      {!asking ? null : payment?.problem ? (
        <SheetSection title={t('connect.askedBy')}>
          <AppCard app={request.app} />
        </SheetSection>
      ) : payment ? (
        <PaymentView request={payment} onBelow={onBelow} />
      ) : request.kind === 'signature' ? (
        <SignatureView request={request} onBelow={onBelow} />
      ) : null}
    </Sheet>
  )
}
