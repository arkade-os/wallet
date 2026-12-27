import { useContext, useRef } from 'react'
import { useBelow } from '../../hooks/useBelow'
import type { PaymentRequest } from '../../lib/connect/types'
import { canConvertCurrency, prettyBitcoinAmount, prettyFiatAmount, prettyHide } from '../../lib/format'
import { Unit } from '../../lib/types'
import { ConfigContext } from '../../providers/config'
import { FiatContext } from '../../providers/fiat'
import { useTranslation } from '../../providers/language'
import { AppFacts, AppRow, AppText } from './AppName'
import Disclosure, { Fact } from './Disclosure'
import { SheetSection } from './Sheet'
import WholeAddress from './WholeAddress'

/** Always the exact sats, whatever the user chose for the rest of the wallet. */
export const exactSats = (sats: number): string => prettyBitcoinAmount(sats, Unit.SATS)

interface PaymentViewProps {
  request: PaymentRequest
  /** Reports how much of what the user has to check is still below the visible part. */
  onBelow: (parts: number) => void
}

export default function PaymentView({ request, onBelow }: PaymentViewProps) {
  const { config } = useContext(ConfigContext)
  const { fromFiat, toFiat } = useContext(FiatContext)
  const { t } = useTranslation()
  const { address, amount, app, available, fee, label, recipient } = request
  const parties = useRef<HTMLDivElement>(null)

  useBelow(parties, onBelow)

  const known =
    recipient.is === 'contact'
      ? t('connect.recipientContact', { name: recipient.name })
      : recipient.is === 'own'
        ? t('connect.recipientOwn')
        : recipient.is === 'paid-before'
          ? t('connect.recipientPaidBefore')
          : t('connect.recipientNew')

  const costs: [string, string][] = [
    [t('connect.fee'), exactSats(fee)],
    [t('common.total'), exactSats(amount + fee)],
    [t('connect.balanceAfter'), config.showBalance ? exactSats(available - amount - fee) : prettyHide(1)],
  ]

  return (
    <>
      <div>
        <p className='text-heading-xl tabular-nums [overflow-wrap:anywhere]'>{exactSats(amount)}</p>
        {canConvertCurrency(config.currency, toFiat, fromFiat) ? (
          <p className='text-muted-foreground'>
            {t('connect.aboutFiat', { amount: prettyFiatAmount(toFiat(amount), config.currency) })}
          </p>
        ) : null}
      </div>
      <div ref={parties} className='flex flex-col gap-5'>
        <SheetSection title={t('connect.to')}>
          <p className='font-medium [overflow-wrap:anywhere]'>{known}</p>
          <WholeAddress address={address} />
        </SheetSection>
        <SheetSection title={t('connect.askedBy')}>
          <AppRow name={app.name} />
        </SheetSection>
      </div>
      {label ? (
        <SheetSection title={t('connect.appSays')}>
          <AppText>{label}</AppText>
        </SheetSection>
      ) : null}
      <dl className='flex flex-col gap-1'>
        {costs.map(([name, value]) => (
          <div key={name} className='flex justify-between gap-4'>
            <dt className='text-muted-foreground'>{name}</dt>
            <dd className='text-right tabular-nums'>{value}</dd>
          </div>
        ))}
      </dl>
      <Disclosure title={t('connect.details')}>
        {label ? (
          <Fact label={t('connect.appSays')}>
            <AppText whole>{label}</AppText>
          </Fact>
        ) : null}
        <AppFacts app={app} />
      </Disclosure>
    </>
  )
}
