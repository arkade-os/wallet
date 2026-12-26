import { type ReactNode, useEffect, useRef, useState } from 'react'
import ArrowIcon from '../../icons/Arrow'
import { hapticSubtle } from '../../lib/haptics'
import { getRecoveryWord, parseRecoveryInput } from '../../lib/recoveryInput'
import type { PinRule } from '../../lib/signers/types'
import { useTranslation } from '../../providers/language'
import Button from '../Button'
import ButtonsOnBottom from '../ButtonsOnBottom'
import Checkbox from '../Checkbox'
import Content from '../Content'
import ErrorMessage from '../Error'
import Header from '../Header'
import InputNsec from '../InputNsec'
import Padded from '../Padded'
import PinInput, { pinFits } from './PinInput'

interface StepPageProps {
  back?: () => void
  buttons?: ReactNode
  children?: ReactNode
  error?: string
  text: string
  title: string
}

/** One page of the flow. A screen reader starts at its title, unless a field took the focus. */
export function StepPage({ back, buttons, children, error, text, title }: StepPageProps) {
  const { t } = useTranslation()
  const page = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!page.current?.contains(document.activeElement)) page.current?.querySelector('h2')?.focus()
  }, [])

  return (
    <>
      <Header text={t('signer.hardwareWallet')} back={back} />
      <Content noRefresh>
        <Padded>
          <div ref={page} className='flex flex-col gap-6 pb-4'>
            <div aria-live='polite' className='flex flex-col gap-2'>
              <h2 tabIndex={-1} className='font-heading text-2xl! font-medium! outline-none'>
                {title}
              </h2>
              <p className='text-base text-neutral-700'>{text}</p>
            </div>
            <div role='alert' className='empty:hidden'>
              {error ? <ErrorMessage error text={error} /> : null}
            </div>
            {children}
          </div>
        </Padded>
      </Content>
      {buttons ? <ButtonsOnBottom>{buttons}</ButtonsOnBottom> : null}
    </>
  )
}

interface ChoiceProps {
  /** Without it the row only explains itself. */
  onClick?: () => void
  hint: string
  label: string
}

export function Choice({ hint, label, onClick }: ChoiceProps) {
  const choose = () => {
    hapticSubtle()
    onClick?.()
  }
  return (
    <button type='button' className='settings-row' disabled={!onClick} onClick={choose}>
      <span className='flex flex-col gap-0.5 text-left'>
        <span>{label}</span>
        <span className='text-sm text-neutral-600'>{hint}</span>
      </span>
      {onClick ? (
        <span aria-hidden className='settings-row__chevron'>
          <ArrowIcon />
        </span>
      ) : null}
    </button>
  )
}

interface NewWordsProps {
  back: () => void
  onChange: (wrote: boolean) => void
  onDone: () => void
  words: string
  wrote: boolean
}

export function NewWords({ back, onChange, onDone, words, wrote }: NewWordsProps) {
  const { t } = useTranslation()
  const numbered = words.split(' ').map((word, index) => ({ word, place: index + 1 }))
  return (
    <StepPage
      back={back}
      title={t('signer.writeWords')}
      text={t('signer.writeWordsText')}
      buttons={<Button label={t('common.continue')} disabled={!wrote} onClick={onDone} />}
    >
      {/* No copy button: a clipboard is no place for them. A browser must not translate them either. */}
      <ol
        aria-label={t('signer.recoveryWords')}
        translate='no'
        className='grid grid-flow-col grid-rows-6 gap-x-6 rounded-xl bg-neutral-50 px-4 py-2'
      >
        {numbered.map(({ place, word }) => (
          <li key={place} className='flex gap-3 py-1 text-base'>
            <span className='w-5 text-right text-neutral-600 tabular-nums'>{place}</span>
            <span className='font-medium'>{word}</span>
          </li>
        ))}
      </ol>
      <Checkbox checked={wrote} onChange={() => onChange(!wrote)} text={t('signer.wroteWords')} />
    </StepPage>
  )
}

export type TypedWords = { value: string; cursor: number | null }

interface OwnWordsProps {
  back: () => void
  onChange: (typed: TypedWords) => void
  onDone: (words: string) => void
  typed: TypedWords
}

export function OwnWords({ back, onChange, onDone, typed }: OwnWordsProps) {
  const { t } = useTranslation()
  const [submitted, setSubmitted] = useState(false)
  const input = parseRecoveryInput(typed.value)
  const phrase = input.kind === 'phrase' ? input : undefined
  const count = phrase?.count ?? 0

  let error = ''
  if (input.kind === 'key') error = t('signer.noPrivateKey')
  if (phrase?.error === 'word') {
    // Not while the word is still being typed.
    const typing = getRecoveryWord(typed.value, typed.cursor)?.index === phrase.wordIndex
    if (submitted || !typing) error = t('init.recoveryWordError', { number: phrase.wordIndex! + 1 })
  }
  if (submitted && phrase?.error === 'count') error = t('init.recoveryWordCountError')
  if (submitted && phrase?.error === 'checksum') error = t('init.recoveryChecksumError')

  const submit = () => {
    setSubmitted(true)
    if (phrase?.mnemonic) onDone(phrase.mnemonic)
  }

  return (
    <StepPage
      back={back}
      title={t('signer.enterWords')}
      text={t('signer.enterWordsText')}
      buttons={<Button label={t('common.continue')} disabled={!typed.value.trim()} onClick={submit} />}
    >
      {/* The label of the shared input is too faint in the dark. */}
      <div className='[--color-neutral-500:var(--neutral-600)]'>
        <InputNsec
          {...typed}
          error={error}
          helperText={t(count === 1 ? 'init.recoveryOneWord' : 'init.recoveryWordCount', { count })}
          label={t('signer.recoveryWords')}
          onChange={(value, cursor) => {
            if (value !== typed.value) setSubmitted(false)
            onChange({ value, cursor })
          }}
          onSubmit={submit}
        />
      </div>
    </StepPage>
  )
}

interface NewPinProps {
  back: () => void
  onChange: (change: { pin?: string; repeat?: string }) => void
  onDone: () => void
  pin: string
  repeat: string
  rule: PinRule
}

export function NewPin({ back, onChange, onDone, pin, repeat, rule }: NewPinProps) {
  const { t } = useTranslation()
  const ready = pinFits(pin, rule) && pin === repeat
  const differs = Boolean(pin) && repeat.length >= pin.length && repeat !== pin
  const submit = () => {
    if (ready) onDone()
  }
  return (
    <StepPage
      back={back}
      title={t('signer.choosePin')}
      text={t('signer.choosePinText')}
      buttons={<Button label={t('common.continue')} disabled={!ready} onClick={submit} />}
    >
      <PinInput
        focus
        label={t('signer.newPin')}
        rule={rule}
        value={pin}
        onChange={(value) => onChange({ pin: value })}
        onEnter={submit}
      />
      <div className='flex flex-col gap-2'>
        <PinInput
          label={t('signer.repeatPin')}
          rule={rule}
          value={repeat}
          onChange={(value) => onChange({ repeat: value })}
          onEnter={submit}
        />
        <p role='alert' className='text-sm text-danger'>
          {differs ? t('signer.pinsDiffer') : null}
        </p>
      </div>
    </StepPage>
  )
}

interface NewCodeProps {
  back: () => void
  code: string
  error: string
  onChange: (wrote: boolean) => void
  onDone: () => void
  wrote: boolean
}

export function NewCode({ back, code, error, onChange, onDone, wrote }: NewCodeProps) {
  const { t } = useTranslation()
  const starts = [...code].flatMap((_, index) => (index % 4 ? [] : [index]))
  return (
    <StepPage
      back={back}
      error={error}
      title={t('signer.writeCode')}
      text={t('signer.writeCodeText', { count: code.length })}
      buttons={<Button label={t('signer.writeCard')} disabled={!wrote} onClick={onDone} />}
    >
      <p translate='no' className='rounded-xl bg-neutral-50 px-4 py-4 text-center font-mono text-xl font-medium'>
        {/* Only the eye sees groups, the text has no spaces. */}
        {starts.map((start) => (
          <span key={start} className='mx-1.5 inline-block'>
            {code.slice(start, start + 4)}
          </span>
        ))}
      </p>
      <Checkbox checked={wrote} onChange={() => onChange(!wrote)} text={t('signer.wroteCode')} />
    </StepPage>
  )
}
