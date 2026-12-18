import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, Copy, Nfc, RefreshCw, Share, TriangleAlert } from 'lucide-react'
import Header from '../../../components/Header'
import Content from '../../../components/Content'
import Padded from '../../../components/Padded'
import FlexCol from '../../../components/FlexCol'
import { TextSecondary } from '../../../components/Text'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import ErrorMessage from '../../../components/Error'
import QrCode from '../../../components/QrCode'
import { CashContext } from '../../../providers/cash'
import { WalletContext } from '../../../providers/wallet'
import { cashStatusLabel } from '../../../lib/arkadeCashTransfer'
import { nfcSupported, writeCashToNfc } from '../../../lib/arkadeCashNfc'
import { canBrowserShareData, shareData } from '../../../lib/share'
import { useCopyToClipboard } from '../../../hooks/useCopyToClipboard'
import { consoleError } from '../../../lib/logs'
import { extractError } from '../../../lib/error'
import { prettyLongText } from '../../../lib/format'
import { useTranslation } from '@/providers/language'

const STATUS_REFRESH_MS = 12_000
const SHAREABLE_STATUSES = new Set(['available', 'unissued', 'exitable'])
const MONITORED_STATUSES = new Set(['available', 'unissued', 'expired', 'exitable', 'recovering', 'sweep-pending'])
const SELF_CLAIM_STATUSES = new Set(['available', 'expired', 'exitable', 'recovering', 'sweep-pending'])

const pillTone = (status?: string) => {
  if (status === 'claimed' || status === 'exited') return 'done'
  if (status === 'expired') return 'wait'
  if (status === 'recovering' || status === 'sweep-pending' || status === 'unissued') return 'wait'
  return 'live'
}

export default function CashDetail() {
  const { voucher: record, pendingToken, clearVoucher, setVoucher } = useContext(CashContext)
  const { refreshCash, cashRecords, claimCash } = useContext(WalletContext)

  const [refreshing, setRefreshing] = useState(false)
  const [claiming, setClaiming] = useState(false)
  const [writing, setWriting] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')

  const { t } = useTranslation()
  const copy = useCopyToClipboard()
  const refreshCashRef = useRef(refreshCash)
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>()

  const stateCopy = (action: 'issued' | 'claimed', status: string | undefined) => {
    if (status === 'claimed') {
      return action === 'claimed' ? t('cash.status.claimedIntoThisWallet') : t('cash.status.claimedBySomeoneElse')
    }
    if (status === 'recovering') return t('cash.status.recovering')
    if (status === 'sweep-pending') return t('cash.status.sweepPending')
    if (status === 'expired') return t('cash.status.expired')
    if (status === 'exitable') return t('cash.status.exitable')
    if (status === 'exited') return t('cash.status.exited')
    return ''
  }

  refreshCashRef.current = refreshCash

  const status = record?.status ?? record?.outcome
  const canShare = Boolean(record?.token) && SHAREABLE_STATUSES.has(status ?? '')
  const canSelfClaim = Boolean(record?.token) && SELF_CLAIM_STATUSES.has(status ?? '')
  const chunks = useMemo(() => (record?.token ? (record.token.match(/.{1,48}/g) ?? []) : []), [record?.token])

  useEffect(() => {
    pendingToken.current = undefined
    return () => {
      clearTimeout(copiedTimer.current)
      clearVoucher()
    }
  }, [])

  useEffect(() => {
    const currentStatus = record?.status ?? record?.outcome
    if (!record?.token || !MONITORED_STATUSES.has(currentStatus ?? '')) return

    let active = true
    let running = false
    const refresh = async () => {
      if (!active || running || document.visibilityState === 'hidden') return
      running = true
      try {
        await refreshCashRef.current?.()
      } catch (err) {
        consoleError(err, t('cash.errors.failedToRefreshVoucherStatus'))
      } finally {
        running = false
      }
    }
    const refreshOnFocus = () => void refresh()
    const refreshOnVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }

    void refresh()
    const interval = window.setInterval(refresh, STATUS_REFRESH_MS)
    window.addEventListener('focus', refreshOnFocus)
    document.addEventListener('visibilitychange', refreshOnVisible)
    return () => {
      active = false
      window.clearInterval(interval)
      window.removeEventListener('focus', refreshOnFocus)
      document.removeEventListener('visibilitychange', refreshOnVisible)
    }
  }, [record?.id, record?.status, record?.token, record?.outcome])

  const onCopy = async () => {
    if (!record?.token) return
    setError('')
    try {
      const didCopy = await copy(record.token)
      setCopied(didCopy)
      clearTimeout(copiedTimer.current)
      copiedTimer.current = setTimeout(() => setCopied(false), 1600)
    } catch (err) {
      setError(extractError(err))
    }
  }

  const onRefresh = async () => {
    setError('')
    setRefreshing(true)
    try {
      await refreshCash?.()
    } catch (err) {
      setError(extractError(err))
    } finally {
      setRefreshing(false)
    }
  }

  const onShare = async () => {
    if (!record?.token) return
    setError('')
    try {
      const data = { text: record.token, title: t('cash.arkadeCashVoucher') }
      if (!canBrowserShareData(data)) {
        await onCopy()
        return
      }
      await shareData(data)
    } catch (err) {
      setError(extractError(err))
    }
  }

  const onWriteNfc = async () => {
    if (!record?.token) return
    setError('')
    setWriting(true)
    try {
      await writeCashToNfc(record.token)
    } catch (err) {
      setError(extractError(err))
    } finally {
      setWriting(false)
    }
  }

  const onClaim = async () => {
    if (!record?.token) return
    setError('')
    setClaiming(true)
    try {
      if (!claimCash) throw new Error(t('cash.unlockWallet'))
      const result = await claimCash(record.token)
      setVoucher(result.record.id)
    } catch (err) {
      setError(extractError(err))
    } finally {
      setClaiming(false)
    }
  }

  if (!record && cashRecords?.length === 0)
    return (
      <>
        <Header text='Cash voucher' back />
        <Content noRefresh>
          <Padded>
            <TextSecondary>{t('cash.loadingVoucher')}</TextSecondary>
          </Padded>
        </Content>
      </>
    )

  if (!record)
    return (
      <>
        <Header text={t('cash.arkadeCashVoucher')} back />
        <Content noRefresh>
          <Padded>
            <TextSecondary>{t('cash.voucherNotFound')}</TextSecondary>
          </Padded>
        </Content>
      </>
    )

  const claimLabel =
    status === 'recovering' || status === 'sweep-pending' ? t('cash.resumeClaim') : t('cash.claimToThisWallet')
  const showState = !canShare

  return (
    <>
      <Header text={t('cash.arkadeCashVoucher')} back />
      <Content onRefresh={onRefresh}>
        <Padded>
          <FlexCol gap='1.25rem'>
            <div className='voucher-hero'>
              <span className='voucher-amount'>{record.amount.toLocaleString()} sats</span>
              <div className='voucher-status-line'>
                <span className={`voucher-pill voucher-pill--${pillTone(status)}`}>
                  {cashStatusLabel(status, record.action)}
                </span>
                <span>{record.action === 'issued' ? t('cash.youIssuedThis') : t('cash.youClaimedThis')}</span>
                <button
                  type='button'
                  className='voucher-refresh'
                  aria-label='Refresh status'
                  title='Refresh status'
                  disabled={refreshing}
                  aria-busy={refreshing || undefined}
                  onClick={onRefresh}
                >
                  <RefreshCw size={16} className={refreshing ? 'voucher-refresh--spinning' : ''} />
                </button>
              </div>
            </div>

            {canShare ? (
              <>
                <div className='voucher-code'>
                  <div className='voucher-qr-frame' role='img' aria-label='Voucher QR code'>
                    <QrCode value={record.token!} />
                  </div>
                  <code className='voucher-secret'>{chunks.join('\n')}</code>
                </div>
                <div className='voucher-actions'>
                  <Button
                    secondary
                    icon={<Copy size={16} />}
                    label={copied ? t('common.copied') : t('common.copy')}
                    onClick={onCopy}
                  />
                  <Button secondary icon={<Share size={16} />} label={t('common.share')} onClick={onShare} />
                  {nfcSupported() && (
                    <Button
                      secondary
                      loading={writing}
                      onClick={onWriteNfc}
                      icon={<Nfc size={16} />}
                      label={t('cash.nfcWrite')}
                    />
                  )}
                </div>
                <p className='voucher-hint'>
                  {status === 'exitable'
                    ? t('cash.hints.readyToClaim')
                    : status === 'unissued'
                      ? t('cash.hints.fundingPending')
                      : t('cash.hints.shareWarning')}
                </p>
              </>
            ) : null}

            {showState ? (
              <div className={`voucher-state voucher-state--${pillTone(status)}`} role='status'>
                {status === 'claimed' || status === 'exited' ? (
                  <CheckCircle2 size={20} aria-hidden='true' />
                ) : (
                  <TriangleAlert size={20} aria-hidden='true' />
                )}
                <div>
                  <strong>{cashStatusLabel(status, record.action)}</strong>
                  <span>{stateCopy(record.action, status)}</span>
                </div>
              </div>
            ) : null}

            <dl className='voucher-meta'>
              <div className='voucher-meta-row'>
                <dt>{t('cash.voucherID')}</dt>
                <dd className='mono'>{prettyLongText(record.id, 8)}</dd>
              </div>
              <div className='voucher-meta-row'>
                <dt>{t('cash.issued')}</dt>
                <dd>{new Date(record.createdAt * 1000).toLocaleString()}</dd>
              </div>
              <div className='voucher-meta-row'>
                <dt>{t('cash.funding')}</dt>
                <dd className='mono'>
                  {record.issues.length ? prettyLongText(record.issues[0].txid, 10) : t('common.loading')}
                </dd>
              </div>
              <div className='voucher-meta-row'>
                <dt>{t('cash.claim')}</dt>
                <dd className='mono'>{record.claims.length ? prettyLongText(record.claims[0].txid, 10) : '—'}</dd>
              </div>
            </dl>

            <ErrorMessage error={!!error} text={error} />
          </FlexCol>
        </Padded>
      </Content>
      {canSelfClaim ? (
        <ButtonsOnBottom>
          <Button label={claimLabel} loading={claiming} onClick={onClaim} />
        </ButtonsOnBottom>
      ) : null}
    </>
  )
}
