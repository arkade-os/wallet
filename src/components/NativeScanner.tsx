import { useEffect, useRef, useState } from 'react'
import type { ScannerProps } from './Scanner'
import { consoleError } from '../lib/logs'
import { registerNativeBack } from '../lib/nativeBack'
import { isNativeIOS } from '../lib/nativePlatform'
import { useTranslation } from '../providers/language'
import Button from './Button'

let cameraReleased = Promise.resolve()
let cameraOwner: symbol | undefined

export default function NativeScanner({ close, label, onData, onError }: ScannerProps) {
  const [error, setError] = useState('')
  const [slow, setSlow] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const { t } = useTranslation()
  const system = isNativeIOS() ? 'iOS' : 'Android'
  const callbacks = useRef({ close, onData, onError, t })
  const cancelled = useRef(false)
  const cancelRef = useRef<() => void>(() => {})
  callbacks.current = { close, onData, onError, t }

  useEffect(
    () =>
      registerNativeBack(() => {
        cancelRef.current()
      }),
    [],
  )

  useEffect(() => {
    if (cancelled.current) return
    let stopped = false
    let suspended = false
    let waitingForPermission = false
    let continuePermission: (() => void) | undefined
    let hint: number | undefined
    setSlow(false)
    const owner = Symbol('camera')
    let cancel: (() => Promise<void>) | undefined
    let cancellation: Promise<void> | undefined
    const hideCamera = () => {
      window.clearTimeout(hint)
      if (cameraOwner !== owner) return
      document.documentElement.classList.remove('native-qr-active')
      cameraOwner = undefined
    }
    const stopCamera = () => {
      if (!cancel || cameraOwner !== owner || cancellation) return
      hideCamera()
      cancellation = cancel().catch(() => undefined)
      cameraReleased = cancellation
    }
    cancelRef.current = () => {
      if (cancelled.current) return
      cancelled.current = true
      stopped = true
      continuePermission?.()
      continuePermission = undefined
      stopCamera()
      callbacks.current.close()
    }
    const fail = (message: string) => {
      setError(message)
      callbacks.current.onError(message)
    }
    const start = async () => {
      await cameraReleased
      const scanner = await import('@tauri-apps/plugin-barcode-scanner')
      if (stopped || suspended) return
      let permission = await scanner.checkPermissions()
      if (stopped || suspended) return
      if (permission !== 'granted') {
        waitingForPermission = true
        try {
          permission = await scanner.requestPermissions()
          if (stopped) return
          if (suspended)
            await new Promise<void>((resolve) => {
              continuePermission = resolve
            })
        } finally {
          waitingForPermission = false
        }
      }
      if (stopped || suspended) return
      if (permission !== 'granted') return fail(callbacks.current.t('native.cameraOff', { system }))
      await cameraReleased
      if (stopped || suspended) return
      if (cameraOwner) return fail(callbacks.current.t('native.cameraBusy'))
      cancel = scanner.cancel
      cameraOwner = owner
      document.documentElement.classList.add('native-qr-active')
      hint = window.setTimeout(() => setSlow(true), 10_000)
      const result = await scanner.scan({ windowed: true, formats: [scanner.Format.QRCode], cameraDirection: 'back' })
      if (stopped || suspended) return
      hideCamera()
      callbacks.current.onData(result.content)
    }
    void start().catch((cause) => {
      if (stopped || suspended) return
      stopCamera()
      consoleError(cause, 'Camera scan')
      fail(callbacks.current.t('native.cameraFailed'))
    })
    const onPause = () => {
      if (stopped) return
      suspended = true
      stopCamera()
      setError(callbacks.current.t('native.scanPaused'))
    }
    const onResume = () => {
      if (stopped || !waitingForPermission) return
      suspended = false
      setError('')
      continuePermission?.()
      continuePermission = undefined
    }
    window.addEventListener('arkade-native-paused', onPause)
    window.addEventListener('arkade-native-resumed', onResume)
    return () => {
      stopped = true
      continuePermission?.()
      stopCamera()
      window.removeEventListener('arkade-native-paused', onPause)
      window.removeEventListener('arkade-native-resumed', onResume)
    }
  }, [attempt, system])

  return (
    <section className='native-qr-overlay' aria-label={label}>
      <div className='native-qr-heading'>
        <h1>{label}</h1>
        <p aria-live='polite'>{slow && !error ? t('native.scanSlow') : t('native.scanHint')}</p>
      </div>
      <div className='native-qr-frame' aria-hidden='true' />
      <div className='native-qr-controls'>
        {error ? (
          <div role='alert' className='native-qr-error'>
            {error}
          </div>
        ) : null}
        {error ? (
          <>
            <Button
              label={t('common.tryAgain')}
              onClick={() => {
                if (cancelled.current) return
                callbacks.current.onError('')
                setError('')
                setAttempt((value) => value + 1)
              }}
            />
            <Button
              label={t('native.appSettings')}
              secondary
              onClick={async () => {
                if (cancelled.current) return
                try {
                  const scanner = await import('@tauri-apps/plugin-barcode-scanner')
                  if (cancelled.current) return
                  await scanner.openAppSettings()
                } catch {
                  if (cancelled.current) return
                  setError(t('native.appSettingsFailed', { system }))
                }
              }}
            />
          </>
        ) : null}
        <Button
          label={t('common.cancel')}
          secondary
          onClick={() => {
            cancelRef.current()
          }}
        />
      </div>
    </section>
  )
}
