import { prettyTimeLeft, useTimeLeft } from '../../hooks/useTimeLeft'
import type { AppRequest } from '../../lib/connect/types'
import { useTranslation } from '../../providers/language'

interface RequestBarProps {
  request: AppRequest
  /** Further requests behind this one. */
  waiting: number
  onReview: () => void
}

/** Only words of the wallet: whoever looks at the screen learns neither the app nor the amount. */
export default function RequestBar({ request, waiting, onReview }: RequestBarProps) {
  const { t } = useTranslation()
  const left = useTimeLeft(request.expiresAt)

  const payment = request.kind === 'payment'
  const title =
    request.phase === 'asking'
      ? t('connect.barTitle')
      : request.phase === 'unknown'
        ? t(payment ? 'connect.unknownTitle' : 'connect.endedTitle')
        : t(payment ? 'connect.notSent' : 'connect.notSigned')

  return (
    <div className='fixed inset-x-0 top-[env(safe-area-inset-top,0px)] z-40 flex h-16 items-center bg-purple-700 text-white'>
      <div className='mx-auto flex w-full max-w-[640px] items-center gap-3 px-4'>
        <div className='min-w-0 flex-1'>
          <p className='text-sm leading-tight font-medium'>{title}</p>
          {request.phase === 'asking' ? (
            <p aria-live='off' className='text-xs tabular-nums'>
              <span role='timer'>{t('connect.endsIn', { time: prettyTimeLeft(left) })}</span>
              {waiting ? `. ${t('connect.moreWaiting', { count: waiting })}` : ''}
            </p>
          ) : null}
        </div>
        <button
          type='button'
          className='min-h-11 shrink-0 rounded-full bg-white px-4 text-sm font-medium text-purple-700 focus-visible:outline-2! focus-visible:outline-offset-2! focus-visible:outline-white!'
          onClick={onReview}
        >
          {t('connect.review')}
        </button>
      </div>
    </div>
  )
}
