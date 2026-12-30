import { newRequestId } from './requestId'

const revisionKey = 'contacts.revision'
const retryKey = 'contacts.retryRevision'
const pageStarted = performance.timeOrigin
const generationKey = 'wallet.contactGeneration'
const initialPaymentKey = 'wallet.initialContactPayment'
const resetPrefix = 'reset:'

export function contactGeneration() {
  return localStorage.getItem(generationKey)
}

export function markContactReset() {
  localStorage.setItem(generationKey, resetPrefix + newRequestId())
}

export function sameContactGeneration(generation: string | null) {
  try {
    const current = contactGeneration()
    // A first payment can create the initial marker while another edit waits. Only reset rotates it.
    return generation === current || (generation === null && !!current && !current.startsWith(resetPrefix))
  } catch {
    return false
  }
}

export async function trackContactPayment() {
  try {
    const previous = contactGeneration()
    if (previous === null && (!navigator.locks?.request || !window.indexedDB)) {
      // Concurrent starts can write the same flag without ever overwriting a reset.
      localStorage.setItem(initialPaymentKey, '1')
      return () => {
        try {
          return localStorage.getItem(initialPaymentKey) === '1' && sameContactGeneration(null)
        } catch {
          return false
        }
      }
    }
    const generation =
      previous ??
      (await withContactsLock(() => {
        const current = contactGeneration()
        if (current) return current
        const first = newRequestId()
        localStorage.setItem(generationKey, first)
        return first
      }))
    if (!previous && generation.startsWith(resetPrefix)) return () => false
    if (contactGeneration() !== generation) return
    return () => sameContactGeneration(generation)
  } catch {
    return undefined
  }
}

function retryAfterReload(required: number) {
  try {
    const [revision, page] = sessionStorage.getItem(retryKey)?.split(':') ?? []
    return Number(revision) === required && Number(page) < pageStarted
  } catch {
    return false
  }
}

function allowReload(required: number) {
  try {
    sessionStorage.setItem(retryKey, required + ':' + pageStarted)
  } catch {
    // Keep refusing the edit if storage is unavailable.
  }
}

function localRevision() {
  const value = Number(localStorage.getItem(revisionKey))
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export type ContactVersion = { generation: string | null; revision: string | null; book: string | null }

export function contactVersion(): ContactVersion | null {
  try {
    return {
      generation: contactGeneration(),
      revision: localStorage.getItem(revisionKey),
      book: localStorage.getItem('contacts'),
    }
  } catch {
    return null
  }
}

function checkContactVersion(version?: ContactVersion) {
  if (!version) return
  const stored = contactVersion()
  if (
    !stored ||
    version.generation !== stored.generation ||
    version.revision !== stored.revision ||
    version.book !== stored.book
  )
    throw new Error('Contacts changed since restore started')
}

function openRevisions(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('wallet.contacts', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('revisions')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
}

function contactsCleared() {
  return !Object.keys(localStorage).some(
    (key) => key === 'contacts' || key === 'recents' || key.startsWith('contacts.'),
  )
}

function canRetryRevision(required: number) {
  const marker = localStorage.getItem(revisionKey)
  if (marker !== null) return marker === '+' + (required - 1)
  return (
    !contactGeneration() &&
    !Object.keys(localStorage).some((key) => key.startsWith('contacts.') && key !== 'contacts.split.v1')
  )
}

// Chrome can grant the next Web Lock before it delivers the previous writer's localStorage changes.
export async function waitForContactRevision(
  required: number,
  cleared?: number,
  version?: ContactVersion,
): Promise<void> {
  if (localRevision() >= required) return
  const reloaded = retryAfterReload(required)
  const canRepair = () => (cleared === required && contactsCleared()) || (reloaded && canRetryRevision(required))
  const ready = await new Promise<boolean>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer)
      window.removeEventListener('storage', check)
    }
    const check = () => {
      try {
        if (localRevision() < required && !canRepair()) return
        stop()
        resolve(true)
      } catch (error) {
        stop()
        reject(error)
      }
    }
    const timer = setTimeout(() => {
      stop()
      resolve(false)
    }, 3000)
    window.addEventListener('storage', check)
    check()
  })
  if (!ready) {
    // Earlier wallets cleared localStorage without recording a reset. Never infer one in the stale document.
    if (canRetryRevision(required)) allowReload(required)
    throw new Error('Contact storage is out of sync')
  }
  if (canRepair()) {
    checkContactVersion(version)
    localStorage.setItem(revisionKey, String(required))
    if (version) version.revision = String(required)
  }
}

function commitRevision(db: IDBDatabase, next: number, cleared: boolean) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('revisions', 'readwrite')
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
    const store = tx.objectStore('revisions')
    store.put(next, 'current')
    if (cleared) store.put(next, 'cleared')
  })
}

async function applyEdit<T>(db: IDBDatabase, write: () => T) {
  const current = localRevision()
  const next = current + 1
  // The plus reserves a digit and identifies an interrupted edit. Older tabs still parse the old number.
  const pending = '+' + current
  localStorage.setItem(revisionKey, pending)
  if (localStorage.getItem(revisionKey) !== pending) throw new Error('Contact storage is unavailable')
  await commitRevision(db, next, false)
  try {
    return write()
  } finally {
    try {
      localStorage.setItem(revisionKey, String(next))
    } catch {
      allowReload(next)
      console.error('Contact storage changed but its revision could not be published')
    }
  }
}

export async function withContactsLock<T>(
  action: () => T,
  options: { beforeReset?: () => Promise<void>; readOnly?: boolean; version?: ContactVersion } = {},
): Promise<T> {
  const { beforeReset, readOnly, version } = options
  const run = async (db?: IDBDatabase) => {
    if (beforeReset) await beforeReset()
    checkContactVersion(version)
    try {
      return db ? await applyEdit(db, action) : action()
    } finally {
      if (version) {
        version.revision = localStorage.getItem(revisionKey)
        version.book = localStorage.getItem('contacts')
      }
    }
  }
  if (!navigator.locks?.request) return run()
  return navigator.locks.request('wallet.contacts', async () => {
    if (!window.indexedDB) return run()
    const db = await openRevisions()
    try {
      const [required, cleared] = await new Promise<[number, number?]>((resolve, reject) => {
        const tx = db.transaction('revisions')
        const store = tx.objectStore('revisions')
        const current = store.get('current')
        const resetRevision = store.get('cleared')
        tx.onabort = () => reject(tx.error)
        tx.oncomplete = () => resolve([current.result ?? 0, resetRevision.result])
      })
      if (!beforeReset) {
        await waitForContactRevision(required, cleared, version)
        if (readOnly) return action()
        return await run(db)
      }
      await commitRevision(db, required, false)
      await beforeReset()
      const next = Math.max(required, localRevision()) + 1
      let result: T
      try {
        result = action()
      } catch (error) {
        if (contactsCleared()) await commitRevision(db, next, true)
        throw error
      }
      try {
        localStorage.setItem(revisionKey, String(next))
      } catch (error) {
        if (!contactsCleared()) throw error
        // The clear succeeded. Only this revision can be acknowledged by an empty address book.
        await commitRevision(db, next, true)
        console.error('Unable to write the local contact revision after reset')
        return result
      }
      await commitRevision(db, next, false)
      return result
    } finally {
      db.close()
    }
  })
}
