import { useContext, useMemo, useState } from 'react'
import Header from '../../../components/Header'
import Content from '../../../components/Content'
import Padded from '../../../components/Padded'
import FlexCol from '../../../components/FlexCol'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import ErrorMessage from '../../../components/Error'
import Scanner from '../../../components/Scanner'
import InputAddress from '../../../components/InputAddress'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { WalletContext } from '../../../providers/wallet'
import { CashContext } from '../../../providers/cash'
import { decodeCashInput } from '../../../lib/arkadeCash'
import { readCashFromNfc, nfcSupported } from '../../../lib/arkadeCashNfc'
import { extractError } from '../../../lib/error'
import { useTranslation } from '@/providers/language'

/** What a pasted code looks like once the scheme/link wrapper is stripped. */
const looksLikeVoucher = (value: string) => /^(?:web\+arkade:\/\/)?t?arkadecash1/i.test(value.trim())

export default function ClaimCash() {
  const { claimCash } = useContext(WalletContext)
  const { navigate } = useContext(NavigationContext)
  const { setVoucher, pendingToken } = useContext(CashContext)

  const [token, setToken] = useState(pendingToken.current ?? '')
  const [scanning, setScanning] = useState(false)
  const [reading, setReading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const { t } = useTranslation()

  // Nudge on a wrong prefix while typing, without nagging about an empty field.
  const typed = token.trim()
  const inputError = useMemo(() => (!typed || looksLikeVoucher(typed) ? '' : t('cash.wrongFormat')), [typed])
  const canClaim = Boolean(typed) && !inputError && !busy

  const finish = async (value: string) => {
    if (!value.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const record = decodeCashInput(value).toString()
      if (!claimCash) throw new Error(t('cash.unlockWallet'))
      const result = await claimCash(record)
      pendingToken.current = undefined
      setVoucher(result.record.id)
      navigate(Pages.CashDetail)
    } catch (err) {
      setError(extractError(err))
    } finally {
      setBusy(false)
    }
  }

  if (scanning)
    return (
      <Scanner
        label={t('cash.voucher')}
        close={() => setScanning(false)}
        onData={(value) => {
          setScanning(false)
          void finish(value)
        }}
        onError={setError}
      />
    )

  return (
    <>
      <Header text={t('cash.claimVoucher')} back />
      <Content>
        <Padded>
          <FlexCol gap='1.25rem'>
            <InputAddress
              name='voucher-code'
              label={t('cash.voucherCode')}
              placeholder={t('cash.pasteVoucherCode')}
              error={inputError}
              value={token}
              onChange={setToken}
              onEnter={() => canClaim && finish(token)}
              openScan={() => setScanning(true)}
            />
            <p className='voucher-hint'>{t('cash.hints.scan')}</p>
            <ErrorMessage error={!!error} text={error} />
            {nfcSupported() && (
              <Button
                secondary
                disabled={busy}
                loading={reading}
                label={t('cash.nfcRead')}
                onClick={async () => {
                  setError('')
                  setReading(true)
                  try {
                    const value = await readCashFromNfc(new AbortController().signal)
                    setReading(false)
                    setToken(value)
                    void finish(value)
                  } catch (err) {
                    setReading(false)
                    setError(extractError(err))
                  }
                }}
              />
            )}
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <Button label={t('cash.claimVoucher')} disabled={!canClaim} loading={busy} onClick={() => finish(token)} />
      </ButtonsOnBottom>
    </>
  )
}
