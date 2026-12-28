// Only contact requests need unchanged inputs between preflight and the worker's coin selection.
export async function withSendLock<T>(
  mode: LockMode,
  run: () => Promise<T>,
  blocked: (reason: 'busy' | 'unavailable') => T,
): Promise<T> {
  if (!navigator.locks?.request) return mode === 'shared' ? run() : blocked('unavailable')
  return navigator.locks.request('wallet.send', { mode, ifAvailable: true }, (lock) => (lock ? run() : blocked('busy')))
}
