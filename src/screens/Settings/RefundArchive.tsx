import { useRef, useState } from 'react'
import Button from '../../components/Button'
import ErrorMessage from '../../components/Error'
import Text from '../../components/Text'
import { useTranslation } from '../../providers/language'

interface Props {
  copy: string
  onCancel: () => void
  onConfirm: () => void
}

export default function RefundArchive({ copy, onCancel, onConfirm }: Props) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const [step, setStep] = useState<'save' | 'select' | 'reading' | 'confirm'>('save')
  const [error, setError] = useState('')

  const save = () => {
    const link = document.createElement('a')
    try {
      link.href = 'data:application/json;charset=utf-8,' + encodeURIComponent(copy)
      link.download = 'arkade-unverified-refunds.json'
      document.body.appendChild(link)
      link.click()
      setError('')
      setStep('select')
    } catch {
      setError(t('settings.refundSaveFailed'))
    } finally {
      link.remove()
    }
  }

  const check = async (file?: File) => {
    if (!file || step !== 'select') return
    setStep('reading')
    setError('')
    try {
      if (file.size === new Blob([copy]).size && (await file.text()) === copy) return setStep('confirm')
    } catch {
      // An unreadable file cannot authorize the switch.
    }
    setError(t('settings.refundCopyMismatch'))
    setStep('select')
  }

  return (
    <>
      <div role='status'>
        {error ? (
          <ErrorMessage error text={error} />
        ) : (
          <Text centered small wrap>
            {t(step === 'confirm' ? 'settings.refundCopyChecked' : 'settings.refundCopyInstructions')}
          </Text>
        )}
      </div>
      {step === 'save' ? (
        <Button label={t('settings.refundSaveCopy')} onClick={save} />
      ) : step === 'confirm' ? (
        <Button variant='destructive' label={t('settings.refundArchiveSwitch')} onClick={onConfirm} />
      ) : (
        <>
          <input
            ref={input}
            hidden
            type='file'
            accept='.json,application/json'
            aria-label={t('settings.refundSelectCopy')}
            onChange={(event) => {
              void check(event.target.files?.[0])
              event.target.value = ''
            }}
          />
          <Button
            label={t('settings.refundSelectCopy')}
            loading={step === 'reading'}
            onClick={() => input.current?.click()}
          />
        </>
      )}
      <Button secondary label={t('common.cancel')} onClick={onCancel} />
    </>
  )
}
