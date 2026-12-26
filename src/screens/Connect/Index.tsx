import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import FlexCol from '../../components/FlexCol'
import Header from '../../components/Header'
import Padded from '../../components/Padded'
import { toast } from '../../components/Toast'
import Abilities from '../../components/connect/Abilities'
import { AppCard, AppFacts, AppRow, AppText } from '../../components/connect/AppName'
import Disclosure, { Fact } from '../../components/connect/Disclosure'
import { TAP_TARGET } from '../../components/connect/Sheet'
import WholeAddress from '../../components/connect/WholeAddress'
import { useDisconnect } from '../../hooks/useDisconnect'
import { useSteady } from '../../hooks/useSteady'
import type { AppConnection, Pairing, PairingProblem } from '../../lib/connect/types'
import { prettyDate } from '../../lib/format'
import { ConnectContext } from '../../providers/connect'
import { useTranslation } from '../../providers/language'
import { NavigationContext } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'

const SLOW_MS = 10_000

type Translate = (key: string, params?: Record<string, string | number>) => string

const refusal = (t: Translate, problem: PairingProblem): [string, string] => {
  const nothing = t('connect.nothingConnected')
  switch (problem) {
    case 'off':
      return [t('connect.offTitle'), nothing]
    case 'host':
      return [t('connect.noHost'), nothing]
    case 'other-tab':
      return [t('connect.otherTab'), nothing]
    case 'storage':
      return [t('connect.storageFailed'), nothing]
    case 'broken':
      return [t('connect.brokenTitle'), t('connect.brokenText')]
    case 'expired':
      return [t('connect.expiredTitle'), t('connect.startAgain')]
    case 'used':
      return [t('connect.usedTitle'), t('connect.startAgain')]
    case 'spending-limit':
      return [t('connect.tooMuchTitle'), `${t('connect.spendingLimitText')} ${nothing}`]
    case 'method':
      return [t('connect.tooMuchTitle'), `${t('connect.methodText')} ${nothing}`]
    case 'signing-name':
      return [t('connect.reservedTitle'), `${t('connect.reservedText')} ${nothing}`]
    case 'network':
      return [t('connect.networkTitle'), nothing]
    case 'operator':
      return [t('connect.otherOperatorTitle'), nothing]
  }
}

export default function ConnectScreen() {
  const { leavePairing, pairing } = useContext(ConnectContext)
  const { goBack } = useContext(NavigationContext)
  const { t } = useTranslation()
  // The page still slides away after the pairing is gone
  const last = useRef(pairing)
  if (pairing) last.current = pairing

  const drop = () => {
    if (!pairing) return
    if (pairing.step === 'asking') toast(t('connect.notConnected'), { duration: 5000 })
    leavePairing()
  }
  // The second half of a double tap must not take another page away
  const left = useRef<Pairing | null | undefined>(null)
  const leave = () => {
    if (left.current === last.current) return
    left.current = last.current
    drop()
    goBack()
  }

  // Back, Escape and the desktop menu take the page away without its buttons: that is a no as well
  const latestDrop = useRef(drop)
  latestDrop.current = drop
  useEffect(() => () => latestDrop.current(), [])

  const shown = last.current
  if (!shown) return <Header text={t('connect.title')} back={leave} />
  const app = shown.step === 'refused' ? shown.problem : shown.step === 'connected' ? shown.connection.id : shown.app.id
  return <Steps key={app} gone={!pairing} pairing={shown} onLeave={leave} />
}

function Steps({ gone, pairing, onLeave }: { gone: boolean; pairing: Pairing; onLeave: () => void }) {
  const { connect } = useContext(ConnectContext)
  const { operatorInfo } = useContext(OperatorContext)
  const { language, t } = useTranslation()
  const disconnect = useDisconnect()
  const [question, setQuestion] = useState<'connect' | 'signing-name' | 'replace'>('connect')
  const replaced = useRef<string[]>([])
  const footer = useRef<HTMLDivElement>(null)
  const ready = useSteady(footer, gone ? undefined : `${pairing.step} ${question}`)

  const start = (replace: string[]) => {
    replaced.current = replace
    connect(replace)
  }

  const date = (ms: number) => prettyDate(Math.floor(ms / 1000), language)
  const card = (app: AppConnection) => (
    <AppCard key={app.id} app={app}>
      <span className='block text-xs text-muted-foreground'>
        {app.ended
          ? t('connect.endedOn', { date: date(app.ended.at) })
          : t('connect.connectedOn', { date: date(app.createdAt) })}
      </span>
    </AppCard>
  )

  const dontConnect = (main?: boolean) => (
    <Button key='no' className={TAP_TARGET} label={t('connect.dontConnect')} onClick={onLeave} secondary={!main} />
  )

  const step = (): [string, ReactNode, ReactNode] => {
    if (pairing.step === 'refused') {
      const [title, text] = refusal(t, pairing.problem)
      return [title, <p>{text}</p>, <Button className={TAP_TARGET} label={t('common.close')} onClick={onLeave} />]
    }

    if (pairing.step === 'connected') {
      const { connection } = pairing
      return [
        t('connect.checkTitle'),
        <>
          <p>{t('connect.checkText')}</p>
          <WholeAddress address={connection.binding.payoutAddress} />
          <p>{t('connect.checkOther')}</p>
          <AppCard app={connection} />
        </>,
        <>
          <Button key='done' className={TAP_TARGET} label={t('connect.done')} onClick={onLeave} />
          <Button
            key='disconnect'
            className={TAP_TARGET}
            disabled={gone}
            label={t('connect.disconnect')}
            onClick={() => {
              void disconnect(connection.id)
              onLeave()
            }}
            secondary
          />
        </>,
      ]
    }

    const { app } = pairing
    if (pairing.step === 'connecting') {
      return [
        t('connect.connecting'),
        <>
          <AppCard app={app} />
          <Slow />
        </>,
        <Button key='cancel' className={TAP_TARGET} label={t('common.cancel')} onClick={onLeave} secondary />,
      ]
    }

    if (pairing.step === 'failed') {
      return [
        t('connect.failedTitle'),
        <>
          <AppCard app={app} />
          <p>{t('connect.failedText')}</p>
        </>,
        <>
          <Button
            key='again'
            className={TAP_TARGET}
            disabled={!ready}
            label={t('common.tryAgain')}
            onClick={() => connect(replaced.current)}
          />
          <Button key='close' className={TAP_TARGET} label={t('common.close')} onClick={onLeave} secondary />
        </>,
      ]
    }

    const { sameName, sameSigningName } = pairing
    const old = [...sameName, ...sameSigningName.filter(({ id }) => sameName.every((other) => other.id !== id))].filter(
      ({ ended }) => !ended,
    )
    const askAboutOld = () => (old.length ? setQuestion('replace') : start([]))

    if (question === 'signing-name') {
      return [
        t('connect.nameTakenTitle'),
        <>
          <Section title={t('connect.signingName')}>
            <AppText className='font-medium'>{app.signingName ?? ''}</AppText>
          </Section>
          <Section title={t('connect.usedBy')}>{sameSigningName.map(card)}</Section>
          <p>{t('connect.nameTakenText')}</p>
        </>,
        <>
          {dontConnect(true)}
          <Button
            key='same'
            className={TAP_TARGET}
            disabled={!ready}
            label={t('connect.sameApp')}
            onClick={askAboutOld}
            secondary
          />
        </>,
      ]
    }

    if (question === 'replace') {
      const many = old.length > 1
      return [
        sameName.some(({ ended }) => !ended) ? t('connect.sameNameTitle') : t('connect.replaceTitle'),
        <>
          {old.map(card)}
          <p>{many ? t('connect.replaceAllText') : t('connect.replaceText')}</p>
        </>,
        <>
          <Button
            key='replace'
            className={TAP_TARGET}
            disabled={!ready}
            label={many ? t('connect.replaceAll') : t('connect.replace')}
            onClick={() => start(old.map(({ id }) => id))}
          />
          <Button
            key='keep'
            className={TAP_TARGET}
            disabled={!ready}
            label={many ? t('connect.keepAll') : t('connect.keepBoth')}
            onClick={() => start([])}
            secondary
          />
          {dontConnect()}
        </>,
      ]
    }

    const end = app.expiresAt ? date(app.expiresAt) : ''
    return [
      t('connect.askTitle'),
      <>
        <AppRow name={app.name} site={app.site} />
        <p className='font-medium'>{t('connect.askText')}</p>
        <Section title={t('connect.willBeAble')}>
          <Abilities app={app} />
        </Section>
        <p>{t('connect.cannot')}</p>
        <p>{t('connect.sameKey')}</p>
        <p>{end ? t('connect.endsOn', { date: end }) : t('connect.noEnd')}</p>
        <Disclosure title={t('connect.details')}>
          <Fact label={t('solvers.fieldRelays')}>
            {app.relays.map((relay) => (
              <span key={relay} className='block'>
                {hostOf(relay)}
              </span>
            ))}
          </Fact>
          <Fact label={t('common.network')}>{operatorInfo.network}</Fact>
          <Fact label={t('settings.operator')}>{operatorInfo.url}</Fact>
          <AppFacts app={app} />
        </Disclosure>
      </>,
      <>
        <Button
          key='connect'
          className={TAP_TARGET}
          disabled={!ready}
          label={t('connect.connect')}
          onClick={sameSigningName.length ? () => setQuestion('signing-name') : askAboutOld}
        />
        {dontConnect()}
      </>,
    ]
  }

  const [title, content, buttons] = step()

  return (
    <>
      <Header text={t('connect.title')} back={onLeave} />
      <Content noRefresh>
        <Padded>
          <FlexCol gap='1.25rem' className='pb-8 text-sm'>
            <Heading key={title}>{title}</Heading>
            {content}
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <div ref={footer} className='flex flex-col gap-2'>
          {buttons}
        </div>
      </ButtonsOnBottom>
    </>
  )
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** Takes the focus when a new step appears, so a screen reader starts there and Tab goes on from there. */
function Heading({ children }: { children: string }) {
  const focus = useCallback((element: HTMLElement | null) => element?.focus({ preventScroll: true }), [])
  return (
    <h1 ref={focus} tabIndex={-1}>
      <span className='text-heading-lg'>{children}</span>
    </h1>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className='flex flex-col gap-2'>
      <h2 className='text-muted-foreground'>{title}</h2>
      {children}
    </section>
  )
}

function Slow() {
  const { t } = useTranslation()
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_MS)
    return () => clearTimeout(timer)
  }, [])
  return <p role='status'>{slow ? t('connect.slow') : ''}</p>
}
