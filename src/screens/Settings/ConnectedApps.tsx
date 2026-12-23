import { useContext, useState } from 'react'
import Button from '../../components/Button'
import Content from '../../components/Content'
import FlexCol from '../../components/FlexCol'
import InputWithScanner from '../../components/InputWithScanner'
import Padded from '../../components/Padded'
import Scanner from '../../components/Scanner'
import WarningBox from '../../components/Warning'
import Abilities from '../../components/connect/Abilities'
import { AppFacts, AppRow, AppText } from '../../components/connect/AppName'
import Disclosure, { Fact } from '../../components/connect/Disclosure'
import { exactSats } from '../../components/connect/PaymentView'
import { TAP_TARGET } from '../../components/connect/Sheet'
import WholeAddress from '../../components/connect/WholeAddress'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../../components/ui/alert-dialog'
import { useDisconnect } from '../../hooks/useDisconnect'
import ArrowIcon from '../../icons/Arrow'
import type { AppConnection, AppPayment } from '../../lib/connect/types'
import { localizedAgo, prettyDate, prettyHide } from '../../lib/format'
import { consoleError } from '../../lib/logs'
import { ConfigContext } from '../../providers/config'
import { ConnectContext } from '../../providers/connect'
import { useTranslation } from '../../providers/language'
import { NavigationContext, Pages } from '../../providers/navigation'
import Header from './Header'

const HOUR = 3_600_000

const isMuted = ({ mutedUntil }: AppConnection): boolean => Boolean(mutedUntil && mutedUntil > Date.now())

const useDate = () => {
  const { language } = useTranslation()
  return (ms: number): string => prettyDate(Math.floor(ms / 1000), language)
}

/** What the connection does right now. */
const useStatus = () => {
  const { host, online } = useContext(ConnectContext)
  const { t } = useTranslation()
  const date = useDate()
  return (app: AppConnection): string => {
    if (app.ended) return t('connect.endedOn', { date: date(app.ended.at) })
    if (isMuted(app)) return t('connect.muted', { date: date(app.mutedUntil!) })
    // Only the tab that answers knows whether an app can be reached
    if (host === 'this-tab' && !online.has(app.id)) return t('connect.offline')
    if (!app.lastRequestAt) return t('connect.waitingForApp')
    const ago = localizedAgo(app.lastRequestAt, t)
    return host === 'this-tab' ? t('connect.connected', { ago }) : t('connect.lastRequest', { ago })
  }
}

export default function ConnectedApps() {
  const { apps } = useContext(ConnectContext)
  const { t } = useTranslation()
  const [selected, setSelected] = useState<string>()
  const [adding, setAdding] = useState(false)
  const app = apps.find(({ id }) => id === selected)

  if (adding) return <AddApp onClose={() => setAdding(false)} />

  return (
    <>
      <Header text={t('connect.apps')} back backFunc={app ? () => setSelected(undefined) : undefined} />
      <Content>
        <Padded>
          <FlexCol gap='1.25rem' className='settings-page'>
            <Notices />
            {app ? <AppDetail app={app} /> : <AppList onAdd={() => setAdding(true)} onSelect={setSelected} />}
          </FlexCol>
        </Padded>
      </Content>
    </>
  )
}

function Notices() {
  const { apps, clockWrong, host, online } = useContext(ConnectContext)
  const { t } = useTranslation()
  const active = apps.filter(({ ended }) => !ended)
  const offline = host === 'this-tab' && active.length > 0 && active.every(({ id }) => !online.has(id))
  return (
    // The orange text of the box is hard to read on its light background
    <div className='flex w-full flex-col gap-3 empty:hidden [&_p]:text-foreground!'>
      {host === 'none' ? <WarningBox text={t('connect.noHost')} /> : null}
      {host === 'other-tab' ? <WarningBox text={t('connect.otherTab')} /> : null}
      {clockWrong ? <WarningBox text={t('connect.clockWrong')} /> : null}
      {offline ? <WarningBox text={t('connect.offlineNotice')} /> : null}
    </div>
  )
}

function AppList({ onAdd, onSelect }: { onAdd: () => void; onSelect: (app: string) => void }) {
  const { apps, payments } = useContext(ConnectContext)
  const { t } = useTranslation()
  const status = useStatus()

  const unknown = ({ id }: AppConnection) => payments.some(({ app, state }) => app === id && state === 'unknown')
  const lastUse = ({ createdAt, lastRequestAt }: AppConnection) => lastRequestAt ?? createdAt
  const current = apps
    .filter((app) => !app.ended || unknown(app))
    .sort((a, b) => Number(unknown(b)) - Number(unknown(a)) || lastUse(b) - lastUse(a))
  const ended = apps.filter((app) => !current.includes(app)).sort((a, b) => (b.ended?.at ?? 0) - (a.ended?.at ?? 0))

  const rows = (list: AppConnection[]) => (
    <div className='settings-row-group'>
      {list.map((app) => (
        <button
          key={app.id}
          type='button'
          className='settings-row focus-visible:outline-2! focus-visible:-outline-offset-2! focus-visible:outline-primary!'
          onClick={() => onSelect(app.id)}
        >
          <AppRow name={app.name}>
            <span className='block text-xs text-muted-foreground'>
              {unknown(app) ? t('connect.paymentUnknown') : status(app)}
            </span>
          </AppRow>
          <span className='settings-row__chevron' aria-hidden='true'>
            <ArrowIcon />
          </span>
        </button>
      ))}
    </div>
  )

  return (
    <>
      <section className='settings-section'>
        <Button className={TAP_TARGET} label={t('connect.title')} onClick={onAdd} secondary />
        {current.length ? (
          rows(current)
        ) : (
          <div className='flex min-h-36 flex-col items-center justify-center gap-2 text-center text-sm'>
            <h2 className='font-medium!'>{t('connect.empty')}</h2>
            <p className='max-w-76 text-muted-foreground'>{t('connect.emptyHint')}</p>
          </div>
        )}
      </section>
      {ended.length ? (
        <section className='settings-section'>
          <p className='settings-section-label'>{t('connect.ended')}</p>
          {rows(ended)}
        </section>
      ) : null}
    </>
  )
}

function AppDetail({ app }: { app: AppConnection }) {
  const { config } = useContext(ConfigContext)
  const { mute, payments } = useContext(ConnectContext)
  const { t } = useTranslation()
  const disconnect = useDisconnect()
  const date = useDate()
  const status = useStatus()
  const [asking, setAsking] = useState(false)

  const isUnknown = ({ state }: AppPayment) => Number(state === 'unknown')
  const paid = payments
    .filter((payment) => payment.app === app.id)
    .sort((a, b) => isUnknown(b) - isUnknown(a) || b.createdAt - a.createdAt)
  const stateOf = ({ state }: AppPayment): string =>
    state === 'sent'
      ? t('connect.stateSent')
      : state === 'sending'
        ? t('connect.stateSending')
        : state === 'not-sent'
          ? t('connect.stateNotSent')
          : t('connect.stateUnknown')

  const endedText = () => {
    switch (app.ended?.by) {
      case 'user':
        return t('connect.disconnected')
      case 'app':
        return t('connect.endedByApp')
      case 'time':
        return t('connect.endedByTime')
      case 'wallet':
        return t('connect.endedByWallet')
    }
  }

  const connected = t('connect.connectedOn', { date: date(app.createdAt) })
  const end = app.expiresAt ? date(app.expiresAt) : ''

  return (
    <div className='flex w-full flex-col gap-5 text-sm'>
      <AppRow name={app.name} site={app.site} />
      <div className='flex flex-col gap-1'>
        <p className='font-medium'>{status(app)}</p>
        {app.ended ? <p>{endedText()}</p> : null}
        <p className='text-muted-foreground'>{connected}</p>
        {app.ended ? null : (
          <p className='text-muted-foreground'>{end ? t('connect.endsOn', { date: end }) : t('connect.noEnd')}</p>
        )}
      </div>
      {app.ended ? null : (
        <section className='flex flex-col gap-2'>
          <h2 className='text-muted-foreground'>{t('connect.can')}</h2>
          <Abilities app={app} />
        </section>
      )}
      <section className='flex flex-col gap-2'>
        <h2 className='text-muted-foreground'>{t('connect.payments')}</h2>
        {paid.length ? (
          <ul className='settings-row-group divide-y divide-border'>
            {paid.map((payment) => (
              <li key={payment.id} className='flex flex-col gap-0.5 p-3'>
                <span className='flex justify-between gap-3 font-medium tabular-nums'>
                  <span>{config.showBalance ? exactSats(payment.amount) : prettyHide(1)}</span>
                  <span>{stateOf(payment)}</span>
                </span>
                {payment.state === 'unknown' ? <span>{t('connect.unknownText')}</span> : null}
                {payment.label ? <AppText>{payment.label}</AppText> : null}
                <span className='text-xs text-muted-foreground'>{date(payment.createdAt)}</span>
                <Disclosure title={t('connect.details')}>
                  {payment.label ? (
                    <Fact label={t('connect.appSays')}>
                      <AppText whole>{payment.label}</AppText>
                    </Fact>
                  ) : null}
                  <Fact label={t('connect.to')}>
                    <WholeAddress address={payment.address} />
                  </Fact>
                </Disclosure>
              </li>
            ))}
          </ul>
        ) : (
          <p>{t('connect.noPayments')}</p>
        )}
      </section>
      <section className='flex flex-col gap-2'>
        <h2 className='text-muted-foreground'>{t('connect.addressGiven')}</h2>
        <WholeAddress address={app.binding.payoutAddress} />
      </section>
      {app.ended ? null : (
        <div className='flex flex-col gap-2'>
          {isMuted(app) ? (
            <Button className={TAP_TARGET} label={t('connect.unmute')} onClick={() => mute(app.id)} secondary />
          ) : (
            <Button
              className={TAP_TARGET}
              label={t('connect.mute')}
              onClick={() => mute(app.id, Date.now() + HOUR)}
              secondary
            />
          )}
          <Button className={TAP_TARGET} label={t('connect.disconnect')} onClick={() => setAsking(true)} secondary />
        </div>
      )}
      <Disclosure title={t('connect.details')}>
        <AppFacts app={app} />
      </Disclosure>
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('connect.disconnectTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('connect.disconnectText')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className='min-h-11'>{t('connect.keep')}</AlertDialogCancel>
            <AlertDialogAction
              className='min-h-11'
              variant='destructive'
              onClick={() => {
                setAsking(false)
                void disconnect(app.id)
              }}
            >
              {t('connect.disconnect')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function AddApp({ onClose }: { onClose: () => void }) {
  const { openLink } = useContext(ConnectContext)
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()
  const [link, setLink] = useState('')
  const [error, setError] = useState('')
  const [scan, setScan] = useState(false)

  const go = (text: string) => {
    if (openLink(text)) return navigate(Pages.Connect)
    setError(t('connect.notALink'))
  }

  if (scan) {
    return (
      <Scanner
        close={() => setScan(false)}
        label={t('connect.title')}
        onData={(text) => {
          setScan(false)
          setLink(text)
          go(text)
        }}
        onError={(err) => consoleError(err, 'ConnectedApps')}
      />
    )
  }

  return (
    <>
      <Header text={t('connect.title')} back backFunc={onClose} />
      <Content>
        <Padded>
          <FlexCol gap='1.25rem' className='settings-page'>
            <p className='text-sm'>{t('connect.emptyHint')}</p>
            <InputWithScanner
              label={t('connect.link')}
              onChange={(text) => {
                setError('')
                setLink(text)
              }}
              onEnter={() => go(link)}
              openScan={() => setScan(true)}
              value={link}
            />
            {/* The input would cut a text that needs two lines */}
            {error ? (
              <p role='alert' className='text-sm text-danger'>
                {error}
              </p>
            ) : null}
            <Button
              className={TAP_TARGET}
              disabled={!link.trim()}
              label={t('common.continue')}
              onClick={() => go(link)}
            />
          </FlexCol>
        </Padded>
      </Content>
    </>
  )
}
