import type { AppConnection } from '../../lib/connect/types'
import { useTranslation } from '../../providers/language'
import { AppText } from './AppName'

/** Everything the connection allows, one line each. The protocol has no switches, so there are none here. */
export default function Abilities({ app }: { app: Pick<AppConnection, 'methods' | 'signingName'> }) {
  const { t } = useTranslation()
  const can = (method: AppConnection['methods'][number]) => app.methods.includes(method)
  return (
    <ul className='flex list-disc flex-col gap-1.5 pl-5 text-sm'>
      <li>{t('connect.abilityInfo')}</li>
      {can('get_balance') ? <li>{t('connect.abilityBalance')}</li> : null}
      {can('ark_pay') ? <li>{t('connect.abilityPay')}</li> : null}
      {can('ark_sign_message') ? (
        <li>
          {t('connect.abilitySign')}
          {app.signingName ? <AppText>{app.signingName}</AppText> : null}
        </li>
      ) : null}
    </ul>
  )
}
