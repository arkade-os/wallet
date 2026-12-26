import { invokeHost, isNativeHost } from './nativeBridge'
import { ArkNote } from '@arkade-os/sdk'
import { arkNoteInUrl } from './arknote'
import { cashTokenInUrl } from './deepLink'
import { parseAppIntent, protocolIntentSearch, toAppIntentState, type AppIntentState } from './appIntent'

type Listener = { unregister(): Promise<void> }
type HostWindow = Window & {
  __ARKADE_NATIVE__?: { platform: string }
  __TAURI__?: {
    event?: {
      listen(event: string, callback: () => void): Promise<() => void>
    }
    core?: {
      addPluginListener(plugin: string, event: string, callback: (value: any) => void): Promise<Listener>
    }
  }
}

export const isNativeAndroid = (): boolean =>
  isNativeHost() && (window as HostWindow).__ARKADE_NATIVE__?.platform === 'android'

export const isNativeIOS = (): boolean => isNativeHost() && (window as HostWindow).__ARKADE_NATIVE__?.platform === 'ios'

export const isNativeMobile = (): boolean => isNativeAndroid() || isNativeIOS()

export const invokeWalletHost = <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
  invokeHost<T>(`plugin:wallet|${command}`, args)

export async function listenWalletHost(event: string, callback: (value: any) => void): Promise<() => void> {
  const host = (window as HostWindow).__TAURI__
  if (!isNativeHost()) return () => {}
  // Rust receives the payment links everywhere but on Android.
  if (event === 'link-error' || (event === 'intent' && !isNativeAndroid())) {
    if (!host?.event?.listen) throw new Error('Native wallet events are unavailable')
    return host.event.listen(`wallet:${event}`, () => callback(undefined))
  }
  if (!isNativeMobile()) return () => {}
  const core = host?.core
  if (!core?.addPluginListener) return () => {}
  const listener = await core.addPluginListener('wallet', event, callback)
  return () => {
    void listener.unregister().catch(() => undefined)
  }
}

export type NativeIntent =
  | AppIntentState
  | { status: 'cash'; token: string }
  | { status: 'note'; note: string; satoshis: number }

export function nativeAppIntent(raw: unknown): NativeIntent | undefined {
  if (typeof raw !== 'string' || raw.length > 6_000) return
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return
  }
  if (url.username || url.password || url.port) return
  let search: string | undefined
  let fragment = ''
  if (url.protocol === 'bitcoin:' || url.protocol === 'lightning:') {
    const request =
      url.protocol === 'lightning:'
        ? `bitcoin:?${new URLSearchParams({ lightning: raw.slice('lightning:'.length) })}`
        : raw
    search = `?${new URLSearchParams({ action: 'send', request })}`
  } else if (url.protocol === 'web+arkade:' || url.protocol === 'arkade:') {
    fragment = raw.replace(/^arkade:/i, 'web+arkade:')
    search = protocolIntentSearch(fragment)
  } else if (url.protocol === 'https:' && url.hostname === 'arkade.money' && url.pathname === '/') {
    search = url.search
    fragment = url.hash.slice(1)
  }
  if (!search && fragment) {
    const token = cashTokenInUrl(fragment)
    if (token) return { status: 'cash', token }
    const note = arkNoteInUrl(fragment)
    if (note) {
      try {
        return { status: 'note', note, satoshis: ArkNote.fromString(note).value }
      } catch {
        return { status: 'invalid', error: 'bad-request' }
      }
    }
  }
  if (!search) return
  const parsed = parseAppIntent(search)
  return parsed ? toAppIntentState(parsed) : undefined
}
