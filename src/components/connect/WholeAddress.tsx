import { Fragment } from 'react'

/** Every character, in groups of four. The gaps are margins, so a copied address has none. */
export default function WholeAddress({ address }: { address: string }) {
  const starts = Array.from({ length: Math.ceil(address.length / 4) }, (_, group) => group * 4)
  return (
    <p className='font-mono text-sm leading-6 text-foreground select-text' data-vaul-no-drag>
      {starts.map((start) => (
        <Fragment key={start}>
          <span className='mr-[1ch] whitespace-nowrap'>{address.slice(start, start + 4)}</span>
          <wbr />
        </Fragment>
      ))}
    </p>
  )
}
