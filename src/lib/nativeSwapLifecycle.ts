import { translate } from './i18n'
import { getActiveLanguage } from './language'
import { isNativeHost } from './nativeBridge'

type Driver = { start(): Promise<void>; stop(): Promise<void> }

const t = (key: string): string => translate(getActiveLanguage(), key)
const paused = () => new Error(t('native.paymentPaused'))
export const paymentsPaused = () => new Error(t('nativeBackup.paymentsPaused'))

let inBackground = false
window.addEventListener('arkade-native-paused', () => (inBackground = true))
window.addEventListener('arkade-native-resumed', () => (inBackground = false))

/** Settles when the app returns from the background; undefined while it is in the foreground. */
export const returnToForeground = (): Promise<unknown> | undefined =>
  inBackground
    ? new Promise((resolve) => window.addEventListener('arkade-native-resumed', resolve, { once: true }))
    : undefined

export function attachNativeSwapLifecycle(client: Driver): () => void {
  if (!isNativeHost()) return () => {}
  let suspended = false
  let disposed = false
  let stopping = Promise.resolve()
  const start = client.start.bind(client)
  const available = () => !disposed && !suspended
  const stop = () => {
    stopping = stopping.then(() => client.stop()).catch(() => undefined)
    return stopping
  }
  client.start = async () => {
    await stopping
    if (!available()) throw paused()
    await start()
    if (!available()) {
      await stop()
      throw paused()
    }
  }
  const onPause = () => {
    suspended = true
    void stop()
  }
  const onResume = () => {
    if (!suspended) return
    suspended = false
    if (!disposed) void client.start().catch(() => undefined)
  }
  window.addEventListener('arkade-native-paused', onPause)
  window.addEventListener('arkade-native-resumed', onResume)
  return () => {
    disposed = true
    window.removeEventListener('arkade-native-paused', onPause)
    window.removeEventListener('arkade-native-resumed', onResume)
  }
}
