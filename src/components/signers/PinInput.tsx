import type { PinRule } from '../../lib/signers/types'
import { useTranslation } from '../../providers/language'
import InputPassword from '../InputPassword'

/** Counts bytes, as the device does: "ä" are two. */
export const pinFits = (pin: string, { min, max, digits }: PinRule): boolean => {
  const { length } = new TextEncoder().encode(pin)
  return length >= min && length <= max && (!digits || /^\d+$/.test(pin))
}

interface PinInputProps {
  disabled?: boolean
  focus?: boolean
  label: string
  onChange: (pin: string) => void
  onEnter?: () => void
  rule: PinRule
  value: string
}

export default function PinInput({ label, onChange, rule, ...props }: PinInputProps) {
  const { t } = useTranslation()
  const range = { min: rule.min, max: rule.max }
  const length = rule.digits ? t('signer.pinDigits', range) : t('signer.pinCharacters', range)
  return (
    // The label of the shared input is too faint on a dark sheet.
    <div className='w-full [--neutral-500:var(--neutral-600)]'>
      <InputPassword
        {...props}
        autoComplete='off'
        inputMode={rule.digits ? 'numeric' : undefined}
        label={`${label} (${length})`}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  )
}
