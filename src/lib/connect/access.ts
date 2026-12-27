import { openConnectStore, type ConnectStore } from './store'

export interface ConnectAccess {
  open: () => ConnectStore
  signal: AbortSignal
  close: () => void
}

export function createConnectAccess(secret: Uint8Array): ConnectAccess {
  const key = secret.slice()
  const controller = new AbortController()
  return {
    signal: controller.signal,
    open() {
      controller.signal.throwIfAborted()
      return openConnectStore(key)
    },
    close() {
      controller.abort()
      key.fill(0)
    },
  }
}
