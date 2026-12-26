import { translate } from './i18n'
import { getActiveLanguage } from './language'
import { invokeHost, isNativeHost } from './nativeBridge'
import { isNativeAndroid, isNativeIOS } from './nativePlatform'

export const notificationApiSupport = isNativeHost()
  ? !isNativeIOS()
  : 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window

// On Android the JS plugin caches permission even after a change in system settings.
const permissionGranted = (native: typeof import('@tauri-apps/plugin-notification')) =>
  isNativeAndroid()
    ? invokeHost<boolean | null>('plugin:notification|is_permission_granted')
    : native.isPermissionGranted()

export const requestPermission = async (): Promise<boolean> => {
  if (!notificationApiSupport) return false
  if (isNativeHost()) {
    const native = await import('@tauri-apps/plugin-notification')
    return (await permissionGranted(native)) || (await native.requestPermission()) === 'granted'
  }
  const result = await Notification.requestPermission()
  return result === 'granted'
}

export const sendNotification = (title: string, body: string) => {
  if (!notificationApiSupport) return
  if (isNativeHost()) {
    void import('@tauri-apps/plugin-notification')
      .then(async (native) => {
        if (!(await permissionGranted(native))) return
        if (isNativeAndroid()) {
          const language = getActiveLanguage()
          await native.createChannel({
            id: 'wallet-activity',
            name: translate(language, 'native.notificationChannel'),
            visibility: native.Visibility.Private,
          })
          native.sendNotification({ title, body, channelId: 'wallet-activity', visibility: native.Visibility.Private })
        } else native.sendNotification({ title, body })
      })
      .catch(() => undefined)
    return
  }
  if (Notification.permission !== 'granted') return
  const options = { body, icon: '/arkade-icon.svg' }
  try {
    new Notification(title, options)
  } catch {
    navigator.serviceWorker.ready.then((registration) => registration.showNotification(title, options)).catch(() => {})
  }
}

export const sendTestNotification = () => {
  const body = 'If you read this, everything is ok'
  const title = 'Test notification'
  sendNotification(title, body)
}
