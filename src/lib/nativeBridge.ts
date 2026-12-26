type HostWindow = Window & {
  __ARKADE_NATIVE__?: { version: number }
  __TAURI__?: { core?: { invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T> } }
}

/** Looks at the marker only: an app whose bridge is broken must fail, not store its secrets as a browser would. */
export const isNativeHost = (): boolean => (window as HostWindow).__ARKADE_NATIVE__?.version === 1

export async function invokeHost<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const invoke = (window as HostWindow).__TAURI__?.core?.invoke
  if (!isNativeHost() || !invoke) throw new Error('Native wallet services are unavailable')
  try {
    return await invoke<T>(command, args)
  } catch (error) {
    // Tauri rejects with the bare string from Rust. Callers take anything but an Error for a wrong password.
    throw error instanceof Error ? error : new Error(String(error))
  }
}
