import { useRef, useEffect, useState } from 'react'
import InputContainer from './InputContainer'
import { StrengthLabel } from './Strength'
import PasswordIcon from '../icons/Password'
import { useTranslation } from '@/providers/language'
import { useClearOnBackground } from '../hooks/useClearOnBackground'

interface InputPasswordProps {
  error?: string
  focus?: boolean
  label?: string
  onChange: (arg0: any) => void
  onEnter?: () => void
  placeholder?: string
  strength?: number
  value?: string
  autoComplete?: string
  disabled?: boolean
  inputMode?: 'numeric'
}

export default function InputPassword({
  error,
  focus,
  label,
  onChange,
  onEnter,
  strength,
  placeholder,
  value,
  autoComplete,
  disabled,
  inputMode,
}: InputPasswordProps) {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)
  useClearOnBackground(() => setVisible(false))

  const input = useRef<HTMLInputElement>(null)

  // focus input when focus prop changes
  useEffect(() => {
    if (focus && input.current) input.current.focus()
  }, [focus, input.current])

  const right = strength ? <StrengthLabel strength={strength} /> : undefined

  return (
    <InputContainer error={error} label={label} right={right}>
      <label className='label min-w-0'>
        <input
          ref={input}
          name={label}
          aria-label={label || placeholder}
          className='input'
          onChange={onChange}
          value={value}
          autoComplete={autoComplete}
          disabled={disabled}
          inputMode={inputMode}
          placeholder={placeholder}
          type={visible ? 'text' : 'password'}
          onKeyUp={(ev) => ev.key === 'Enter' && onEnter && onEnter()}
        />
      </label>
      <button
        type='button'
        aria-label={t('components.toggleVisibility')}
        aria-pressed={visible}
        onClick={() => setVisible(!visible)}
        style={{ padding: '12px' }}
      >
        <PasswordIcon visible={visible} />
      </button>
    </InputContainer>
  )
}
