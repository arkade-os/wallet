import { useContext, useEffect, useState } from 'react'
import { ArkAddress, toXOnlySignerHex } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import Button from '../../components/Button'
import ErrorMessage from '../../components/Error'
import InputContainer from '../../components/InputContainer'
import QrCode from '../../components/QrCode'
import SheetModal from '../../components/SheetModal'
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard'
import { contactDisplayName, readContacts, type Contact } from '../../lib/contacts'
import {
  contactForRequest,
  decideRequest,
  decision,
  listenForRequests,
  liveRequest,
  peerFor,
  publishRequest,
  requestCode,
  validRequest,
  type ContactSession,
  type PaymentRequest,
  type Peer,
} from '../../lib/contactRequests'
import { emptySendInfo, FlowContext } from '../../providers/flow'
import { useTranslation } from '../../providers/language'
import { NavigationContext, Pages } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'

type Identity = { session: ContactSession; own: Peer }
const inboxLimit = 200

export function useRequestIdentity() {
  const {
    contactSession: session,
    svcWallet,
    wallet,
    executorSettledCount,
    revalidatingOperator,
  } = useContext(WalletContext)
  const {
    operatorInfo: { network, signerPubkey, url },
  } = useContext(OperatorContext)
  const [identity, setIdentity] = useState<Identity>()
  const ready =
    session &&
    !session.signal.aborted &&
    session.network === network &&
    url === wallet.operatorUrl &&
    !revalidatingOperator
  useEffect(() => {
    setIdentity(undefined)
    if (!ready || !session || !svcWallet) return
    let disposed = false
    void svcWallet
      .getAddress()
      .then((address) => {
        if (
          !disposed &&
          !session.signal.aborted &&
          hex.encode(ArkAddress.decode(address).serverPubKey) === toXOnlySignerHex(signerPubkey)
        )
          setIdentity({ session, own: { address, key: session.pubkey } })
      })
      .catch(() => {})
    return () => {
      disposed = true
    }
  }, [session, svcWallet, ready, signerPubkey, executorSettledCount])
  return ready && identity?.session === session ? identity : undefined
}

export function RequestMoney({ identity, contact }: { identity: Identity; contact: Contact }) {
  const { t } = useTranslation()
  const { svcWallet } = useContext(WalletContext)
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [note, setNote] = useState('')
  const [status, setStatus] = useState<'ready' | 'sending' | 'sent' | 'failed'>('ready')
  const { own, session } = identity
  const to = peerFor(contact, own, session.network)
  if (!to) return null
  const amount = Number(text)
  const sending = status === 'sending'
  function close() {
    if (!sending) setOpen(false)
  }
  async function send(peer: Peer) {
    setStatus('sending')
    try {
      if (!contactForRequest(readContacts(), peer) || (await svcWallet?.getAddress()) !== own.address) throw new Error()
      const event = session.encode(own.address, peer, amount, note.trim())
      await publishRequest(event, session.signal)
      if (!session.signal.aborted) {
        setStatus('sent')
        setText('')
        setNote('')
      }
    } catch {
      setStatus('failed')
    }
  }
  return (
    <>
      <Button
        secondary
        label={t('requests.ask')}
        onClick={() => {
          setStatus('ready')
          setOpen(true)
        }}
      />
      <SheetModal isOpen={open} onClose={close}>
        <div className='contact-form'>
          <h2>{t('requests.from', { name: contactDisplayName(contact) })}</h2>
          {status === 'sent' ? (
            <>
              <p role='status'>{t('requests.sent')}</p>
              <Button label={t('requests.done')} onClick={close} />
            </>
          ) : (
            <>
              <InputContainer label={t('requests.amount')}>
                <input
                  aria-label={t('requests.amount')}
                  className='input'
                  inputMode='numeric'
                  maxLength={16}
                  disabled={sending}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              </InputContainer>
              <InputContainer label={t('requests.note')}>
                <input
                  aria-label={t('requests.note')}
                  className='input'
                  maxLength={120}
                  disabled={sending}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </InputContainer>
              <p className='contact-request-help'>{t('requests.expires')}</p>
              <ErrorMessage error={status === 'failed'} text={t('requests.failed')} />
              <Button
                label={t('requests.send')}
                loading={sending}
                disabled={sending || !/^\d+$/.test(text) || !validRequest(amount, note)}
                onClick={() => void send(to)}
              />
              <Button secondary label={t('common.cancel')} disabled={sending} onClick={close} />
            </>
          )}
        </div>
      </SheetModal>
    </>
  )
}

export function ContactInbox({ identity, contacts }: { identity: Identity; contacts: Contact[] }) {
  const { session, own } = identity
  const { t } = useTranslation()
  const copy = useCopyToClipboard()
  const { setAppIntent, setSendInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const [showCode, setShowCode] = useState(false)
  const [error, setError] = useState(false)
  const [issue, setIssue] = useState<'offline' | 'partial'>()
  const [attempt, setAttempt] = useState(0)
  const [requests, setRequests] = useState<PaymentRequest[]>([])
  const code = requestCode(own, session.network)
  const linked = contacts.some((c) => peerFor(c, own, session.network))

  useEffect(() => {
    setIssue(undefined)
    setRequests((list) => list.filter((r) => contactForRequest(contacts, r.from) && liveRequest(r)))
    if (!linked) return
    let active = true
    const refresh = () => setRequests((list) => list.filter((r) => liveRequest(r) && decision(r) !== 'declined'))
    const stop = listenForRequests(
      session,
      own.address,
      contacts,
      (r) => {
        if (!active || decision(r) === 'declined') return
        setRequests((list) =>
          list.some((it) => it.id === r.id)
            ? list
            : [...list, r].sort((a, b) => b.created - a.created).slice(0, inboxLimit + 1),
        )
      },
      (reason) => {
        if (active) setIssue((previous) => (previous === 'offline' ? previous : reason))
      },
    )
    const timer = setInterval(refresh, 30_000)
    window.addEventListener('storage', refresh)
    return () => {
      active = false
      stop()
      clearInterval(timer)
      window.removeEventListener('storage', refresh)
    }
  }, [session, own, contacts, linked, attempt])

  async function decline(r: PaymentRequest) {
    try {
      await decideRequest(r, 'declined', session)
      setRequests((list) => list.filter((it) => it.id !== r.id))
    } catch {
      setError(true)
    }
  }

  function review(r: PaymentRequest) {
    if (session.signal.aborted || !liveRequest(r) || decision(r) || !contactForRequest(readContacts(), r.from))
      return setError(true)
    setAppIntent(undefined)
    setSendInfo({ ...emptySendInfo, recipient: r.from.address, satoshis: r.amount, contactRequest: r })
    navigate(Pages.SendForm)
  }

  const visible = requests.filter(
    (r) => contactForRequest(contacts, r.from) && liveRequest(r) && decision(r) !== 'declined',
  )
  return (
    <section className='settings-section'>
      <div className='contact-section-head'>
        <h2 className='settings-section-label'>{t('requests.title')}</h2>
        <button className='contact-picker-trigger' type='button' onClick={() => setShowCode(true)}>
          {t('requests.myCode')}
        </button>
      </div>
      <SheetModal isOpen={showCode} onClose={() => setShowCode(false)}>
        <div className='contact-form'>
          <h2>{t('requests.myCode')}</h2>
          <p className='contact-request-help'>{t('requests.share')}</p>
          <div className='contact-request-qr'>
            <QrCode value={code} />
          </div>
          <code className='contact-request-code' data-testid='request-code'>
            {code}
          </code>
          <Button label={t('requests.copy')} onClick={() => void copy(code)} />
          <Button label={t('requests.done')} secondary onClick={() => setShowCode(false)} />
        </div>
      </SheetModal>
      {!linked ? (
        <p className='contact-request-help'>{t('requests.setup')}</p>
      ) : (
        <>
          {issue || visible.length > inboxLimit ? (
            <Button
              secondary
              label={t(issue === 'offline' ? 'requests.offline' : 'requests.partial')}
              onClick={() => setAttempt((n) => n + 1)}
            />
          ) : null}
          {visible.length === 0 && !issue && <p className='contact-request-help'>{t('requests.empty')}</p>}
          <ErrorMessage error={error} text={t('requests.unavailable')} />
          {visible.slice(0, inboxLimit).map((r) => {
            const state = decision(r)
            const contact = contactForRequest(contacts, r.from)!
            return (
              <article className='contact-request-card' key={r.id}>
                <div className='contact-section-head'>
                  <bdi>{contactDisplayName(contact)}</bdi>
                  <strong>{r.amount.toLocaleString()} sats</strong>
                </div>
                {r.note ? (
                  <p>
                    <bdi>{r.note}</bdi>
                  </p>
                ) : null}
                <small>{new Date(r.created * 1000).toLocaleString()}</small>
                <code className='contact-request-code'>{r.from.address}</code>
                {state ? (
                  <strong>{t(state === 'paid' ? 'requests.paid' : 'requests.submitted')}</strong>
                ) : (
                  <div className='contact-detail-actions'>
                    <Button secondary label={t('requests.decline')} onClick={() => void decline(r)} />
                    <Button label={t('requests.review')} onClick={() => review(r)} />
                  </div>
                )}
              </article>
            )
          })}
        </>
      )}
    </section>
  )
}
