import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useClearOnBackground } from '../../hooks/useClearOnBackground'
import HardwareWalletIcon from '../../icons/HardwareWallet'
import { registerNativeBack } from '../../lib/nativeBack'
import type { SignerLink, SignerPrompt as Prompt } from '../../lib/signers/types'
import { useTranslation } from '../../providers/language'
import Button from '../Button'
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from '../ui/drawer'
import PinInput, { pinFits } from './PinInput'

/** A screen reader hears at most four steps, however many signatures there are. */
const spokenCount = (done: number, total: number): number =>
  done >= total ? total : done - (done % Math.ceil(total / 4))

interface SignerPromptProps {
  link: SignerLink
  /** Replaces the sentence above the PIN. */
  pinText?: string
}

/** Everything that the hardware wallet needs from the user. Mount it once, it opens above any sheet. */
export default function SignerPrompt({ link, pinText }: SignerPromptProps) {
  const { t } = useTranslation()
  const { prompt } = useSyncExternalStore(link.subscribe, link.getSnapshot)
  const [pin, setPin] = useState('')
  const [answered, setAnswered] = useState<Prompt>()
  // The sheet still shows the last prompt while it slides out.
  const [shown, setShown] = useState(prompt)
  if (prompt && prompt !== shown) setShown(prompt)
  if (!prompt && pin) setPin('')
  useClearOnBackground(() => setPin(''))

  const sheet = useRef<HTMLDivElement>(null)
  const open = Boolean(prompt)

  useEffect(() => {
    if (!open) return
    const cancel = () => link.cancel()
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      cancel()
    }
    // In the capture phase, otherwise a sheet below closes and the app leaves the screen.
    window.addEventListener('keydown', handleKeyDown, true)
    const unregister = registerNativeBack(cancel)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      unregister()
    }
  }, [link, open])

  // Never the cancel button: somebody who still types would press it.
  const firstFocus = () => sheet.current?.querySelector('input') ?? sheet.current

  useEffect(() => {
    const target = prompt && firstFocus()
    if (target && (target !== sheet.current || !target.contains(document.activeElement))) target.focus()
  }, [prompt])

  if (!shown) return null

  const waiting = answered === shown
  const answer = (act: () => void) => {
    setAnswered(shown)
    act()
  }
  const submitPin = () => {
    if (shown.kind !== 'pin' || !pinFits(pin, shown.rule)) return
    setPin('')
    answer(() => shown.submit(pin))
  }

  const text =
    shown.kind === 'pin'
      ? (pinText ?? t('signer.enterPin'))
      : shown.kind === 'other-signer'
        ? t('signer.otherCard')
        : shown.kind === 'unlock'
          ? t('signer.unlock')
          : shown.message
  const spoken =
    shown.kind === 'signing'
      ? t('signer.signed', { done: spokenCount(shown.done, shown.total), total: shown.total })
      : text

  return (
    // Not dismissible: a hand that holds a card touches the screen.
    <Drawer open={open} dismissible={false}>
      <DrawerContent className='[&>:first-child]:hidden!' initialFocus={firstFocus}>
        <div
          ref={sheet}
          tabIndex={-1}
          className='flex min-h-0 flex-col gap-5 overflow-y-auto px-5 pt-6 pb-[calc(2rem+env(safe-area-inset-bottom,0px))] outline-none'
        >
          <div className='flex flex-col gap-1.5'>
            <DrawerTitle className='text-xl! font-medium!'>{shown.title}</DrawerTitle>
            <DrawerDescription aria-hidden className='text-base text-neutral-700'>
              {text}
            </DrawerDescription>
          </div>
          <p role='status' className='sr-only'>
            {spoken}
          </p>
          {shown.kind === 'present' || shown.kind === 'signing' ? (
            <div aria-hidden className='flex flex-col items-center gap-6 pt-3'>
              <div className='relative flex size-24 items-center justify-center rounded-full bg-(--purple10) text-(--purpletext)'>
                {shown.kind === 'present' ? (
                  <span className='absolute inset-0 rounded-full bg-(--purple10) [animation-duration:2s] motion-safe:animate-ping' />
                ) : null}
                <HardwareWalletIcon size={44} />
              </div>
              {/* Keeps its place while it is empty, so that the sheet does not jump when the first signature starts. */}
              <div className='h-1.5 w-full overflow-hidden rounded-full bg-neutral-100'>
                <div
                  className='h-full rounded-full bg-(--purpletext) transition-[width]'
                  style={{ width: shown.kind === 'signing' ? `${(100 * shown.done) / (shown.total || 1)}%` : 0 }}
                />
              </div>
            </div>
          ) : null}
          {shown.kind === 'pin' ? (
            <div className='flex flex-col gap-2'>
              <PinInput
                label={t('signer.pin')}
                rule={shown.rule}
                value={pin}
                disabled={waiting}
                onChange={setPin}
                onEnter={submitPin}
              />
              <div role='alert' className='text-sm'>
                {/* A card that has a PIN refuses the new one first, and nobody typed that here. */}
                {shown.wrong && answered ? <p className='text-danger'>{t('signer.wrongPin')}</p> : null}
                {shown.triesLeft === 1 ? <p className='font-medium text-danger'>{t('signer.lastTry')}</p> : null}
                {shown.triesLeft && shown.triesLeft > 1 ? (
                  <p>{t('signer.triesLeft', { count: shown.triesLeft })}</p>
                ) : null}
              </div>
            </div>
          ) : null}
          <div className='flex flex-col gap-1'>
            {shown.kind === 'pin' ? (
              <Button
                label={t('common.continue')}
                disabled={!waiting && !pinFits(pin, shown.rule)}
                loading={waiting}
                onClick={submitPin}
              />
            ) : null}
            {shown.kind === 'other-signer' ? (
              <Button label={t('signer.useCard')} loading={waiting} onClick={() => answer(() => shown.accept())} />
            ) : null}
            {shown.kind === 'unlock' ? (
              <Button label={t('common.tryAgain')} loading={waiting} onClick={() => answer(() => shown.retry())} />
            ) : null}
            <Button label={t('common.cancel')} secondary onClick={() => link.cancel()} />
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  )
}
