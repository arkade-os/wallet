import { useEffect, useRef } from 'react'
import type { SignatureField, SignatureRequest } from '../../lib/connect/types'
import { prettyDate, prettyNumber } from '../../lib/format'
import { useTranslation } from '../../providers/language'
import { AppFacts, AppName, AppRow, AppText } from './AppName'
import Disclosure, { Fact } from './Disclosure'
import { SheetSection } from './Sheet'

interface SignatureViewProps {
  request: SignatureRequest
  /** Reports how many of the fields are still below the visible part. */
  onBelow: (fields: number) => void
}

export default function SignatureView({ request, onBelow }: SignatureViewProps) {
  const { language, t } = useTranslation()
  const list = useRef<HTMLUListElement>(null)
  // Names may repeat, so the place in the message is the key
  const fields = Array.from(request.fields.entries())

  useEffect(() => {
    const area = list.current?.closest('[data-sheet-body]')
    if (!area) return
    const measure = () => {
      const edge = area.getBoundingClientRect().bottom + 1
      const rows = Array.from(list.current?.children ?? [])
      onBelow(rows.filter((row) => row.getBoundingClientRect().bottom > edge).length)
    }
    measure()
    area.addEventListener('scroll', measure, { passive: true })
    window.addEventListener('resize', measure)
    return () => {
      area.removeEventListener('scroll', measure)
      window.removeEventListener('resize', measure)
    }
  }, [])

  const meaning = ({ format, own, value }: SignatureField): [string, string?] => {
    switch (format) {
      case 'key':
        return [t(own ? 'connect.fieldKeyOwn' : 'connect.fieldKeyOther')]
      case 'program':
        return [t(own ? 'connect.fieldAddressOwn' : 'connect.fieldAddressOther')]
      case 'bytes':
        return [t('connect.fieldBytes', { count: value.length / 2 })]
      case 'sats':
        // As text: a number would round what the user signs. An odd value must not throw either.
        return [`${/^\d+$/.test(value) ? prettyNumber(value, 0) : value} sats`, t('connect.fieldSats')]
      case 'time': {
        const date = prettyDate(Number(value), language)
        const passed = date && Number(value) * 1000 < Date.now()
        return [date || value, passed ? t('connect.fieldPassed') : undefined]
      }
      default:
        return [value]
    }
  }

  return (
    <>
      <SheetSection title={t('connect.signingAs')}>
        <AppText className='font-medium'>{request.signingName}</AppText>
        {request.sharedWith.length ? (
          <>
            <p className='text-muted-foreground'>{t('connect.alsoUsedBy')}</p>
            {Array.from(request.sharedWith.entries(), ([place, name]) => (
              <AppName key={place} name={name} />
            ))}
          </>
        ) : (
          <p className='text-muted-foreground'>{t('connect.onlyThisApp')}</p>
        )}
      </SheetSection>
      {request.label ? (
        <SheetSection title={t('connect.appSays')}>
          <AppText>{request.label}</AppText>
        </SheetSection>
      ) : null}
      <SheetSection title={t('connect.whatYouSign')}>
        <p className='text-muted-foreground'>{t('connect.namesNote')}</p>
        <ul ref={list} className='divide-y divide-border'>
          {fields.map(([place, field]) => {
            const [value, note] = meaning(field)
            return (
              <li key={place} className='py-2'>
                <AppText className='text-xs text-muted-foreground'>{field.label ?? field.name}</AppText>
                <p className='font-medium [overflow-wrap:anywhere]'>{value}</p>
                {note ? <p className='text-xs text-muted-foreground'>{note}</p> : null}
              </li>
            )
          })}
        </ul>
      </SheetSection>
      <SheetSection title={t('connect.askedBy')}>
        <AppRow name={request.app.name} />
      </SheetSection>
      <Disclosure title={t('connect.exactData')}>
        {request.label ? (
          <Fact label={t('connect.appSays')}>
            <AppText whole>{request.label}</AppText>
          </Fact>
        ) : null}
        {fields.map(([place, field]) => (
          <div key={place}>
            <dt className='text-muted-foreground'>
              <AppText whole>{field.name}</AppText>
              {field.label ? <AppText whole>{field.label}</AppText> : null}
            </dt>
            <dd className='font-mono text-xs [overflow-wrap:anywhere]'>{field.value}</dd>
          </div>
        ))}
        {request.sharedWith.length ? (
          <Fact label={t('connect.alsoUsedBy')}>
            {Array.from(request.sharedWith.entries(), ([place, name]) => (
              <AppName key={place} name={name} whole />
            ))}
          </Fact>
        ) : null}
        <Fact label={t('connect.exactMessage')}>
          <span className='font-mono text-xs'>{request.preimage}</span>
        </Fact>
        <Fact label='SHA-256'>
          <span className='font-mono text-xs'>{request.digest}</span>
        </Fact>
        <AppFacts app={request.app} />
      </Disclosure>
    </>
  )
}
