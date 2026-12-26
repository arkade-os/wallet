import { useRef, type ReactNode } from 'react'
import { useSteady } from '../../hooks/useSteady'
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from '../ui/drawer'

/** For each button of this feature: 44 px high and with a visible focus, which the global styles remove. */
export const TAP_TARGET =
  'min-h-11! focus-visible:outline-2! focus-visible:outline-offset-2! focus-visible:outline-primary!'

interface SheetProps {
  open: boolean
  onClose: () => void
  title: string
  text: string
  /** Stands for all that the user decides about. `ready` starts over when it changes. */
  content: string
  children?: ReactNode
  /** `ready`: the sheet stood still long enough for a tap that says yes. */
  footer: (ready: boolean) => ReactNode
}

export default function Sheet({ open, onClose, title, text, content, children, footer }: SheetProps) {
  const box = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLSpanElement>(null)
  const ready = useSteady(box, open ? content : undefined)
  // The second tap on the button that opened it lands outside, before anybody could read the sheet
  const seen = useRef(false)
  seen.current = open && (seen.current || ready)

  return (
    <Drawer
      open={open}
      dismissible={seen.current}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DrawerContent
        initialFocus={heading}
        className='motion-reduce:animate-none! motion-reduce:transition-none! data-[vaul-drawer-direction=bottom]:max-h-[90dvh]'
      >
        <div ref={box} className='flex min-h-0 flex-col'>
          <DrawerHeader role='status' className='shrink-0 text-left!'>
            <DrawerTitle>
              <span ref={heading} tabIndex={-1} className='text-heading-md'>
                {title}
              </span>
            </DrawerTitle>
            <DrawerDescription>{text}</DrawerDescription>
          </DrawerHeader>
          {children ? (
            // A shadow at the lower edge says that there is more. Its cover comes with the end of the content.
            <div
              data-sheet-body
              className='flex min-h-0 flex-col gap-5 overflow-y-auto overscroll-contain bg-[linear-gradient(var(--popover),var(--popover)),linear-gradient(transparent,color-mix(in_oklab,var(--foreground)_14%,transparent))] bg-size-[100%_1.5rem,100%_0.75rem] bg-bottom bg-no-repeat px-4 pb-4 [background-attachment:local,scroll]'
            >
              {children}
            </div>
          ) : null}
          <div className='flex shrink-0 flex-col gap-2 border-t border-border px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]'>
            {footer(ready)}
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  )
}

export function SheetSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className='flex flex-col gap-1'>
      <h3 className='text-xs text-muted-foreground'>{title}</h3>
      {children}
    </section>
  )
}
