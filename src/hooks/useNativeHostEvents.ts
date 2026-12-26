import { useEffect, useRef } from 'react'
import { handleNativeBack } from '../lib/nativeBack'
import { invokeWalletHost, isNativeAndroid, isNativeMobile, listenWalletHost } from '../lib/nativePlatform'
import { consoleError } from '../lib/logs'

// Only one host command may be in flight, even when replacing the whole app shell.
let settingBack = Promise.resolve()
function setBackHandler(enabled: boolean) {
  settingBack = settingBack.then(() => invokeWalletHost<void>('set_back_handler', { enabled })).catch(consoleError)
}

type Options = { backEnabled: boolean; onBack?: () => void; onResume?: () => void }

export function useNativeHostEvents({ backEnabled, onBack, onResume }: Options): void {
  const current = useRef({ onBack, onResume })
  current.current = { onBack, onResume }
  useEffect(() => {
    if (!isNativeMobile()) return
    let stopped = false
    const disposers: (() => void)[] = []
    const listen = async (name: string, callback: (value: any) => void) => {
      const dispose = await listenWalletHost(name, (value) => {
        if (!stopped) callback(value)
      })
      if (stopped) dispose()
      else disposers.push(dispose)
    }
    void Promise.all([
      ...(isNativeAndroid()
        ? [
            listen('back', () => {
              if (!handleNativeBack()) current.current.onBack?.()
            }),
          ]
        : []),
      listen('lifecycle', (value) => {
        if (value?.state === 'inactive') window.dispatchEvent(new Event('arkade-native-inactive'))
        if (value?.state === 'paused') window.dispatchEvent(new Event('arkade-native-paused'))
        if (value?.state === 'resumed') {
          window.dispatchEvent(new Event('arkade-native-resumed'))
          current.current.onResume?.()
        }
      }),
    ]).catch(consoleError)
    return () => {
      stopped = true
      if (isNativeAndroid()) setBackHandler(false)
      disposers.forEach((dispose) => dispose())
    }
  }, [])

  useEffect(() => {
    if (!isNativeAndroid()) return
    setBackHandler(backEnabled)
  }, [backEnabled])
}
