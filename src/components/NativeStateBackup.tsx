import { useRef, useState } from 'react'
import { extractError } from '../lib/error'
import { isNativeHost } from '../lib/nativeBridge'
import {
  exportNativeStateBackup,
  hasPendingNativeStateRestore,
  importNativeStateBackup,
} from '../lib/nativeStateBackup'
import { useClearOnBackground } from '../hooks/useClearOnBackground'
import { useTranslation } from '../providers/language'
import Button from './Button'
import ErrorMessage from './Error'
import FlexCol from './FlexCol'
import InputPassword from './InputPassword'
import SheetModal from './SheetModal'
import Text from './Text'
import { DrawerDescription, DrawerTitle } from './ui/drawer'

type Props = {
  mode: 'export' | 'import'
  exportState?: (password: string) => Promise<void>
  onRestored?: () => void
}

export default function NativeStateBackup({
  mode,
  exportState = exportNativeStateBackup,
  onRestored = () => window.location.reload(),
}: Props) {
  const [open, setOpen] = useState(false)
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [accepted, setAccepted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const resuming = useRef(hasPendingNativeStateRestore())
  const { t } = useTranslation()
  useClearOnBackground(() => {
    setPassword('')
    setConfirmation('')
  })
  if (!isNativeHost()) return null
  const exporting = mode === 'export'

  const close = () => {
    if (busy) return
    setOpen(false)
    setPassword('')
    setConfirmation('')
    setAccepted(false)
    setError('')
    // A restore that stopped halfway comes before everything else, and the boot asks how to go on with it.
    if (!resuming.current && hasPendingNativeStateRestore()) window.location.reload()
  }
  const submit = async () => {
    if (busy) return
    setError('')
    if (Array.from(password).length < 12) {
      setError(t('nativeBackup.shortPassword'))
      return
    }
    if (exporting && password !== confirmation) {
      setError(t('components.passwordsMustMatch'))
      return
    }
    if (!exporting && !accepted) {
      setError(t('nativeBackup.havePasswordFirst'))
      return
    }
    setBusy(true)
    try {
      if (exporting) await exportState(password)
      else await importNativeStateBackup(password)
      setPassword('')
      setConfirmation('')
      setOpen(false)
      setSaved(exporting)
      if (!exporting) onRestored()
    } catch (error) {
      const message = extractError(error)
      if (message === 'USER_CANCELLED') {
        setPassword('')
        setConfirmation('')
        setAccepted(false)
        setOpen(false)
        return
      }
      setError(message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button
        label={t(exporting ? 'nativeBackup.exportLabel' : 'nativeBackup.importLabel')}
        secondary
        onClick={() => {
          setSaved(false)
          setOpen(true)
        }}
      />
      {saved ? (
        <Text small wrap>
          {t('nativeBackup.saved')}
        </Text>
      ) : null}
      <SheetModal isOpen={open} onClose={close}>
        <div className='max-h-[calc(80dvh-5rem)] w-full overflow-y-auto overscroll-contain [scrollbar-color:var(--neutral-400)_transparent] [scrollbar-width:thin]'>
          <FlexCol gap='1rem'>
            <DrawerTitle>{t(exporting ? 'nativeBackup.exportTitle' : 'nativeBackup.importTitle')}</DrawerTitle>
            <DrawerDescription>
              {t(exporting ? 'nativeBackup.exportHint' : 'nativeBackup.importHint')}
            </DrawerDescription>
            {exporting ? (
              <Text small wrap>
                {t('nativeBackup.exportPauses')}
              </Text>
            ) : null}
            <InputPassword
              label={t('nativeBackup.password')}
              value={password}
              autoComplete='new-password'
              disabled={busy}
              placeholder={t('nativeBackup.minPassword')}
              onChange={(event) => setPassword(event.target.value)}
            />
            {exporting ? (
              <InputPassword
                label={t('nativeBackup.confirmPassword')}
                value={confirmation}
                autoComplete='new-password'
                disabled={busy}
                placeholder={t('nativeBackup.repeatPassword')}
                onChange={(event) => setConfirmation(event.target.value)}
              />
            ) : (
              <label className='flex items-start gap-2 text-sm'>
                <input
                  type='checkbox'
                  checked={accepted}
                  disabled={busy}
                  onChange={(event) => setAccepted(event.target.checked)}
                />
                {t('nativeBackup.havePassword')}
              </label>
            )}
            <ErrorMessage error={Boolean(error)} text={error} />
            <Button
              label={t(exporting ? 'nativeBackup.encryptAndSave' : 'nativeBackup.chooseFile')}
              loading={busy}
              disabled={busy}
              onClick={submit}
            />
            <Button label={t('common.cancel')} secondary disabled={busy} onClick={close} />
          </FlexCol>
        </div>
      </SheetModal>
    </>
  )
}
