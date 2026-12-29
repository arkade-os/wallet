import { useContext, useEffect, useRef, useState } from 'react'
import { ArkAddress, toXOnlySignerHex } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import Button from '../../components/Button'
import ErrorMessage from '../../components/Error'
import InputContainer from '../../components/InputContainer'
import QrCode from '../../components/QrCode'
import SheetModal from '../../components/SheetModal'
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard'
import { contactDisplayName, readContacts, type Contact } from '../../lib/contacts'
import { contactAddress, isContactAddress } from '../../lib/contactDiscovery'
import {
  blockedSender,
  contactForRequest,
  declineRequest,
  decision,
  listenForRequests,
  linkInbox,
  liveRequest,
  peerFor,
  requestAmountError,
  RequestHistoryError,
  requestCode,
  validRequest,
  type ContactSession,
  type PaymentRequest,
  type Peer,
} from '../../lib/contactRequests'
import { prettyBitcoinAmount } from '../../lib/format'
import { lnurlSends, subscribeLnurlSends } from '../../lib/lnurlSends'
import { Unit } from '../../lib/types'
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

interface LinkProps {
  session: ContactSession
  own: string
  target: Contact | PaymentRequest
  onLinked: () => void
}

export function LinkInbox({ session, own, target, onLinked }: LinkProps) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [session, own])
  const invitation = 'from' in target
  async function link() {
    if (busy) return
    const pending = new AbortController()
    controller.current = pending
    const signal = AbortSignal.any([pending.signal, session.signal])
    setBusy(true)
    setFailed(false)
    const ok = await linkInbox(session, own, target, signal).catch(() => false)
    if (signal.aborted) return
    setBusy(false)
    if (ok) onLinked()
    else setFailed(true)
  }
  return (
    <>
      <p className='contact-request-help'>{t(invitation ? 'requests.acceptHelp' : 'requests.linkHelp')}</p>
      <ErrorMessage error={failed} text={t('requests.linkError')} />
      <Button
        label={t(invitation ? 'requests.accept' : 'requests.link')}
        secondary
        loading={busy}
        disabled={busy}
        onClick={link}
      />
    </>
  )
}

export function RequestMoney({ identity, contact }: { identity: Identity; contact: Contact }) {
  const { t } = useTranslation()
  const { svcWallet } = useContext(WalletContext)
  const { operatorInfo } = useContext(OperatorContext)
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [note, setNote] = useState('')
  const [status, setStatus] = useState<'ready' | 'sending' | 'sent' | 'failed'>('ready')
  const [cooldown, setCooldown] = useState(false)
  const { own, session } = identity
  const to = peerFor(contact, own, session.network)
  const key = to?.key
  useEffect(() => {
    if (!open || !key || status === 'sent' || status === 'sending') return
    const wait = session.retryAfterMs(key)
    setCooldown(wait > 0)
    if (!wait) return
    const timer = setTimeout(() => setCooldown(false), Math.ceil(wait))
    return () => clearTimeout(timer)
  }, [open, key, session, status])
  const grant = contact.requestGrant
  if (!to || !grant) return null
  const amount = /^\d+$/.test(text) ? Number(text) : NaN
  const lightning = isContactAddress(own.address)
  const amountError = !lightning && Number.isSafeInteger(amount) ? requestAmountError(amount, operatorInfo) : undefined
  const sending = status === 'sending'
  function close() {
    if (!sending) setOpen(false)
  }
  async function send(peer: Peer) {
    setStatus('sending')
    try {
      if (!svcWallet || (!lightning && (await svcWallet.getAddress()) !== own.address) || !grant) throw new Error()
      if (!(await session.publish(own.address, peer, amount, note.trim(), grant))) return setStatus('ready')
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
              <p className='contact-request-help'>{t(lightning ? 'requests.lnExpires' : 'requests.expires')}</p>
              {amountError ? <ErrorMessage error text={t(amountError)} /> : null}
              <ErrorMessage error={status === 'failed'} text={t('requests.failed')} />
              {cooldown ? <p role='status'>{t('requests.cooldown')}</p> : null}
              <Button
                label={t('requests.send')}
                loading={sending}
                disabled={sending || cooldown || Boolean(amountError) || !validRequest(amount, note)}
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

export function ContactInbox({
  identity,
  contacts,
  handle,
  onLinked,
}: {
  identity: Identity
  contacts: Contact[]
  handle?: string
  onLinked: () => void
}) {
  const { session, own } = identity
  const { t } = useTranslation()
  const copy = useCopyToClipboard()
  const { setAppIntent, setSendInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const [showCode, setShowCode] = useState(false)
  const [error, setError] = useState<'requests.historyUnavailable' | 'requests.unavailable'>()
  const [issue, setIssue] = useState<'offline' | 'partial'>()
  const [attempt, setAttempt] = useState(0)
  const [inbox, setInbox] = useState<{ requests: PaymentRequest[]; overflow: boolean }>({
    requests: [],
    overflow: false,
  })
  const code = requestCode(own, session.network)
  const linked = Boolean(handle) || contacts.some((c) => peerFor(c, own, session.network))

  function visibleRequest(r: PaymentRequest) {
    const state = decision(r)
    if (!liveRequest(r) || state === 'declined') return false
    if (!isContactAddress(r.to.address)) return Boolean(contactForRequest(contacts, r.from))
    if (r.to.address !== handle) return false
    if (contactForRequest(contacts, r.from)) return true
    if (contacts.some((c) => c.requestKey === r.from.key || contactAddress(c.address) === r.from.address)) return false
    const blocked = blockedSender(r.to.key, r.from.key)
    if (blocked === true) return false
    if (blocked === 'historyUnavailable' || state === 'historyUnavailable') return 'historyUnavailable'
    return true
  }

  useEffect(() => {
    setIssue(undefined)
    setInbox(({ requests }) => ({
      requests: requests.filter((r) => visibleRequest(r) !== false),
      overflow: false,
    }))
    if (!linked) return
    let active = true
    const refresh = () =>
      setInbox((state) => ({
        ...state,
        requests: state.requests.filter((r) => liveRequest(r) && decision(r) !== 'declined'),
      }))
    const knownKeys = new Set(contacts.map((c) => c.requestKey))
    const stop = listenForRequests(
      session,
      own.address,
      contacts,
      (r) => {
        if (!active || decision(r) === 'declined') return
        setInbox((state) => {
          if (state.requests.some((it) => it.id === r.id)) return state
          const known = (row: PaymentRequest) => knownKeys.has(row.from.key)
          const next = [...state.requests, r].sort(
            (a, b) => Number(known(b)) - Number(known(a)) || b.created - a.created,
          )
          return {
            requests: next.slice(0, inboxLimit),
            // Declining a visible request cannot recover an omitted envelope. Keep Retry until the next backfill.
            overflow: state.overflow || next.length > inboxLimit,
          }
        })
      },
      (reason) => {
        if (active) setIssue((previous) => (previous === 'offline' ? previous : reason))
      },
      handle,
    )
    const timer = setInterval(refresh, 30_000)
    const unsubscribe = subscribeLnurlSends(refresh)
    window.addEventListener('storage', refresh)
    return () => {
      active = false
      unsubscribe()
      stop()
      clearInterval(timer)
      window.removeEventListener('storage', refresh)
    }
  }, [session, own, contacts, linked, attempt, handle])

  async function decline(r: PaymentRequest, block = false) {
    try {
      await declineRequest(r, session, block)
      setError(undefined)
      setInbox((state) => ({ ...state, requests: state.requests.filter((it) => it.id !== r.id) }))
    } catch (error) {
      setError(error instanceof RequestHistoryError ? 'requests.historyUnavailable' : 'requests.unavailable')
    }
  }

  function review(r: PaymentRequest) {
    const state = decision(r)
    if (state === 'historyUnavailable') return setError('requests.historyUnavailable')
    if (session.signal.aborted || !liveRequest(r) || state || !contactForRequest(readContacts(), r.from))
      return setError('requests.unavailable')
    setAppIntent(undefined)
    setSendInfo({ ...emptySendInfo, recipient: r.from.address, satoshis: r.amount, contactRequest: r })
    navigate(Pages.SendForm)
  }

  let historyUnavailable = error === 'requests.historyUnavailable'
  const visible = inbox.requests.filter((r) => {
    const show = visibleRequest(r)
    if (show === 'historyUnavailable') historyUnavailable = true
    return show === true
  })
  const receipts = handle ? lnurlSends() : []
  const statusText = {
    historyUnavailable: t('requests.historyUnavailable'),
    paid: t('requests.paid'),
    submitted: t('requests.submitted'),
  }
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
          {issue || inbox.overflow ? (
            <Button
              secondary
              label={t(issue === 'offline' ? 'requests.offline' : 'requests.partial')}
              onClick={() => setAttempt((n) => n + 1)}
            />
          ) : null}
          {visible.length === 0 && !issue && !inbox.overflow && !error && !historyUnavailable && (
            <p className='contact-request-help'>{t('requests.empty')}</p>
          )}
          {error === 'requests.unavailable' ? <ErrorMessage error text={t(error)} /> : null}
          {historyUnavailable ? <ErrorMessage error text={statusText.historyUnavailable} /> : null}
          {visible.map((r) => {
            const state = decision(r, (txid) =>
              receipts.some(
                (s) =>
                  s.txid === txid &&
                  s.receiverConfirmed === true &&
                  s.target === r.from.address &&
                  s.amountSat === r.amount,
              ),
            )
            if (state === 'declined') return null
            const contact = contactForRequest(contacts, r.from)
            if (!contact && handle)
              return (
                <article className='contact-request-card' key={r.id}>
                  <strong>{t('requests.firstRequest')}</strong>
                  <bdi className='wrap-anywhere'>{r.from.address}</bdi>
                  <LinkInbox session={session} own={handle} target={r} onLinked={onLinked} />
                  <div className='contact-detail-actions'>
                    <Button secondary label={t('requests.decline')} onClick={() => void decline(r)} />
                    <Button secondary label={t('requests.block')} onClick={() => void decline(r, true)} />
                  </div>
                </article>
              )
            return (
              <article className='contact-request-card' key={r.id}>
                <div className='contact-section-head'>
                  <bdi>{contactDisplayName(contact)}</bdi>
                  <strong>{prettyBitcoinAmount(r.amount, Unit.SATS)}</strong>
                </div>
                {r.note ? (
                  <p>
                    <bdi>{r.note}</bdi>
                  </p>
                ) : null}
                <small>{new Date(r.created * 1000).toLocaleString()}</small>
                <code className='contact-request-code'>{r.from.address}</code>
                {state ? (
                  <strong>{statusText[state]}</strong>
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
