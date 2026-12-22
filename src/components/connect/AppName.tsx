import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import type { AppConnection } from '../../lib/connect/types'
import { useTranslation } from '../../providers/language'
import UnverifiedBadge from '../UnverifiedBadge'
import Disclosure, { Fact } from './Disclosure'

const SHOWN = 30

/** Words of an app: a line of their own, in quotes, as plain text. Cut unless `whole`, which is for details. */
export function AppText({ children, className, whole }: { children: string; className?: string; whole?: boolean }) {
  const letters = Array.from(children)
  return (
    <bdi className={cn('block [overflow-wrap:anywhere]', className)}>
      “{whole || letters.length <= SHOWN ? children : `${letters.slice(0, SHOWN).join('')}…`}”
    </bdi>
  )
}

/** The name an app gave itself, never without the mark that nobody checked it. */
export function AppName({ name, whole }: { name: string; whole?: boolean }) {
  return (
    // Both have the left margin of the badge, so they line up when it wraps
    <span className='-ml-1.5 flex flex-wrap items-center gap-y-0.5'>
      <AppText whole={whole} className='ml-1.5 font-medium text-foreground'>
        {name}
      </AppText>
      <UnverifiedBadge />
    </span>
  )
}

export function AppRow({ name, site, children }: { name: string; site?: string; children?: ReactNode }) {
  const { t } = useTranslation()
  return (
    <span className='flex min-w-0 items-center gap-3 text-left text-sm'>
      <span
        aria-hidden='true'
        className='flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-base font-semibold text-foreground uppercase'
      >
        {Array.from(name.trim())[0]}
      </span>
      <span className='min-w-0 flex-1'>
        <AppName name={name} />
        {site ? (
          <span className='block text-xs text-muted-foreground'>
            {t('connect.siteClaim')}
            <AppText className='text-foreground'>{site}</AppText>
          </span>
        ) : null}
        {children}
      </span>
    </span>
  )
}

type AppClaims = Pick<AppConnection, 'id' | 'name' | 'site' | 'signingName'>

/** For screens that show nothing else of the app: its short name, and the rest behind a toggle. */
export function AppCard({ app, children }: { app: AppClaims; children?: ReactNode }) {
  const { t } = useTranslation()
  return (
    <div>
      <AppRow name={app.name}>{children}</AppRow>
      <Disclosure title={t('connect.details')}>
        <AppFacts app={app} />
      </Disclosure>
    </div>
  )
}

/** Everything an app says about itself, in full length. */
export function AppFacts({ app }: { app: AppClaims }) {
  const { t } = useTranslation()
  return (
    <>
      <Fact label={t('connect.appName')}>
        <AppName name={app.name} whole />
      </Fact>
      {app.site ? (
        <Fact label={t('connect.site')}>
          <AppText whole>{app.site}</AppText>
        </Fact>
      ) : null}
      {app.signingName ? (
        <Fact label={t('connect.signingName')}>
          <AppText whole>{app.signingName}</AppText>
        </Fact>
      ) : null}
      <Fact label={t('connect.appKey')}>
        <span className='font-mono text-xs'>{app.id}</span>
      </Fact>
    </>
  )
}
