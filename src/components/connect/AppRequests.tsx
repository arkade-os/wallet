import { useContext, useEffect, useRef, useState } from 'react'
import { useDisconnect } from '../../hooks/useDisconnect'
import { useTimeLeft } from '../../hooks/useTimeLeft'
import type { AppConnection, AppRequest, RequestPhase } from '../../lib/connect/types'
import { SettingsOptions } from '../../lib/types'
import { cn } from '../../lib/utils'
import { ConnectContext } from '../../providers/connect'
import { useTranslation } from '../../providers/language'
import { NavigationContext, overlayHandler, Pages } from '../../providers/navigation'
import { OptionsContext } from '../../providers/options'
import Button from '../Button'
import { toast } from '../Toast'
import { AppCard } from './AppName'
import { exactSats } from './PaymentView'
import RequestBar from './RequestBar'
import RequestSheet from './RequestSheet'
import Sheet, { SheetSection, TAP_TARGET } from './Sheet'

const MINUTE = 60_000
const MANY_DECLINES = 3
const SLIDE_MS = 500

const isOver = ({ phase }: AppRequest): boolean => phase !== 'asking' && phase !== 'working'

/** The bar and the sheet for what connected apps ask. Lives next to the page, so no page change can close it. */
export default function AppRequests() {
  const { answer, dismiss, mute, requests } = useContext(ConnectContext)
  const { navigate, screen } = useContext(NavigationContext)
  const { option, setOption } = useContext(OptionsContext)
  const { t } = useTranslation()
  const disconnect = useDisconnect()

  const [open, setOpen] = useState(false)
  // The request that the user opened. The sheet never moves on to another one: each needs a tap of its own.
  const [opened, setOpened] = useState<AppRequest>()
  // What was answered here counts as answered, even while the provider still lists it as asking
  const [answers, setAnswers] = useState<Record<string, boolean>>({})
  const [annoying, setAnnoying] = useState<AppConnection>()
  const declines = useRef<{ app: string; at: number }[]>([])
  const finished = useRef(new Set<string>())
  const slidesUntil = useRef(0)

  const waiting = requests.filter(
    ({ expiresAt, id, phase }) => phase === 'asking' && expiresAt > Date.now() && !(id in answers),
  )
  const left = useTimeLeft((open && !annoying ? opened : waiting[0])?.expiresAt ?? 0)
  const live = requests.find(({ id }) => id === opened?.id)
  const approved = Boolean(opened && answers[opened.id])

  const phase = ((): RequestPhase => {
    const given = live?.phase ?? 'ended'
    if (given === 'asking') return approved ? 'working' : left ? 'asking' : 'ended'
    // After a yes, nobody can say that nothing happened
    return given === 'ended' && approved ? 'unknown' : given
  })()

  // While the sheet slides away it keeps what it showed: by then the request is answered or gone
  const shown = useRef({ request: opened, phase, left })
  if (open) shown.current = { request: live ?? opened, phase, left }

  const respond = (request: AppRequest, yes: boolean) => {
    setAnswers((all) => ({ ...all, [request.id]: yes }))
    answer(request.id, yes)
  }

  const finish = (request?: AppRequest): boolean => {
    if (!request || !isOver(request) || finished.current.has(request.id)) return false
    finished.current.add(request.id)
    dismiss(request.id)
    return true
  }

  const shut = () => {
    slidesUntil.current = Date.now() + SLIDE_MS
    setOpen(false)
    overlayHandler.close()
  }

  const decline = (request: AppRequest) => {
    respond(request, false)
    const now = Date.now()
    declines.current = [...declines.current, { app: request.app.id, at: now }].filter(({ at }) => now - at < MINUTE)
    if (declines.current.filter(({ app }) => app === request.app.id).length >= MANY_DECLINES) {
      declines.current = declines.current.filter(({ app }) => app !== request.app.id)
      return setAnnoying(request.app)
    }
    if (request.kind === 'signature' || !request.problem) toast(t('connect.declined'))
    shut()
  }

  // The one way out of the sheet, for its buttons as well as for swipe, tap outside, Escape and Back
  const close = () => {
    if (!open) return
    if (!annoying && opened) {
      if (phase === 'asking') return decline(opened)
      finish(live)
    }
    shut()
  }

  const approve = () => {
    if (!open || !opened || phase !== 'asking' || Date.now() >= opened.expiresAt) return
    respond(opened, true)
  }

  const review = (request: AppRequest) => {
    // On a short screen it would lie on the sheet
    toast.dismiss()
    setAnnoying(undefined)
    setOpened(request)
    setOpen(true)
  }

  const seePayments = () => {
    if (!open) return
    finish(live)
    setOpen(false)
    overlayHandler.forget()
    if (option !== SettingsOptions.ConnectedApps) setOption(SettingsOptions.ConnectedApps)
    if (screen !== Pages.Settings) navigate(Pages.Settings)
  }

  const latest = useRef({ close, open })
  latest.current = { close, open }

  useEffect(() => {
    if (open) overlayHandler.open(() => latest.current.close())
  }, [open, annoying])

  useEffect(() => overlayHandler.forget, [])

  useEffect(() => {
    let ours = false
    // Before any other listener: Escape must reach neither the page nor the handler in App.
    // Nor may a second press while the sheet slides away, or a key that is still held after that.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      ours = latest.current.open || Date.now() < slidesUntil.current || (ours && event.repeat)
      if (!ours) return
      event.stopImmediatePropagation()
      latest.current.close()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  const openId = open ? opened?.id : undefined
  // The user approved it and closed the sheet before the end. The bar shows the result until they have seen it.
  const isNews = ({ id, phase }: AppRequest) =>
    id !== openId && (phase === 'unknown' || (phase === 'not-sent' && answers[id] !== false))

  useEffect(() => {
    for (const request of requests) {
      if (request.id === openId || isNews(request) || !finish(request)) continue
      if (request.phase === 'signed') toast(t('connect.signed'))
      if (request.phase === 'paid' && request.kind === 'payment') {
        toast(t('connect.paid', { amount: exactSats(request.amount) }))
      }
    }
  }, [requests, openId])

  const next = waiting[0] ?? requests.find((request) => isNews(request) && !finished.current.has(request.id))

  return (
    <>
      {annoying ? (
        <Sheet
          key={`annoying ${annoying.id}`}
          open={open}
          onClose={close}
          title={t('connect.annoyingTitle')}
          text={t('connect.annoyingText')}
          content={annoying.id}
          footer={(ready) => (
            <>
              <Button
                className={TAP_TARGET}
                disabled={!ready}
                label={t('connect.mute')}
                onClick={() => {
                  mute(annoying.id, Date.now() + 60 * MINUTE)
                  shut()
                }}
              />
              <Button
                className={TAP_TARGET}
                disabled={!ready}
                label={t('connect.disconnect')}
                onClick={() => {
                  void disconnect(annoying.id)
                  shut()
                }}
                red
              />
              <Button className={TAP_TARGET} label={t('connect.notNow')} onClick={close} secondary />
            </>
          )}
        >
          <SheetSection title={t('connect.askedBy')}>
            <AppCard app={annoying} />
          </SheetSection>
        </Sheet>
      ) : shown.current.request ? (
        <RequestSheet
          key={shown.current.request.id}
          open={open}
          request={shown.current.request}
          phase={shown.current.phase}
          left={shown.current.left}
          onApprove={approve}
          onClose={close}
          onPayments={seePayments}
        />
      ) : null}
      {/* Right before the page and the toasts, which make room for the bar. So far down, a toast would cover the title
          of an open sheet. */}
      <div
        role='status'
        className={cn(
          next && '[&+.page]:top-[calc(env(safe-area-inset-top,0px)+4rem)]!',
          next && !open && '[&~section_[data-sonner-toaster]]:top-[calc(env(safe-area-inset-top,0px)+5rem)]!',
        )}
      >
        {next ? (
          <RequestBar request={next} waiting={Math.max(0, waiting.length - 1)} onReview={() => review(next)} />
        ) : null}
      </div>
    </>
  )
}
