import { newRequestId } from './requestId'

const revisionKey = 'contacts.revision'
const retryKey = 'contacts.retryRevision'
const pageStarted = performance.timeOrigin
const generationKey = 'wallet.contactGeneration'

export function contactGeneration() {
  return localStorage.getItem(generationKey)
}

export function trackContactPayment() {
  try {
    const previous = contactGeneration()
    const generation = previous ?? newRequestId()
    if (!previous) localStorage.setItem(generationKey, generation)
    if (contactGeneration() !== generation) return
    return () => {
      try {
        return contactGeneration() === generation
      } catch {
        return false
      }
    }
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
export async function waitForContactRevision(required: number, cleared?: number): Promise<void> {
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
  if (canRepair()) localStorage.setItem(revisionKey, String(required))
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
  options: { beforeReset?: () => Promise<void>; readOnly?: boolean } = {},
): Promise<T> {
  const { beforeReset, readOnly } = options
  const run = async () => {
    if (beforeReset) await beforeReset()
    return action()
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
        await waitForContactRevision(required, cleared)
        if (readOnly) return action()
        return await applyEdit(db, action)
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
