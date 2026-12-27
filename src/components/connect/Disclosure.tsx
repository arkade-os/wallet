import type { ReactNode } from 'react'

/** What not everybody needs at first sight. */
export default function Disclosure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className='text-sm'>
      <summary className='min-h-11 cursor-pointer rounded py-3 text-muted-foreground focus-visible:outline-2! focus-visible:outline-primary!'>
        {title}
      </summary>
      <dl className='flex flex-col gap-3 pb-3 select-text' data-vaul-no-drag>
        {children}
      </dl>
    </details>
  )
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className='text-xs text-muted-foreground'>{label}</dt>
      <dd className='[overflow-wrap:anywhere]'>{children}</dd>
    </div>
  )
}
