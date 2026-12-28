const revisionKey = 'contacts.revision'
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

// Chrome can grant the next Web Lock before it delivers the previous writer's localStorage changes.
export async function waitForContactRevision(required: number, cleared?: number): Promise<void> {
  if (localRevision() >= required) return
  const resetVisible = () => cleared === required && contactsCleared()
  await new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer)
      window.removeEventListener('storage', check)
    }
    const check = () => {
      if (localRevision() >= required || resetVisible()) {
        stop()
        resolve()
      }
    }
    const timer = setTimeout(() => {
      stop()
      reject(new Error('Contact storage is out of sync'))
    }, 3000)
    window.addEventListener('storage', check)
    check()
  })
  if (resetVisible()) localStorage.setItem(revisionKey, String(required))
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

export async function withContactsLock<T>(write: () => T, { reset = false } = {}): Promise<T> {
  if (!navigator.locks?.request) return write()
  return navigator.locks.request('wallet.contacts', async () => {
    if (!window.indexedDB) return write()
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
      if (!reset) await waitForContactRevision(required, cleared)
      const next = Math.max(required, localRevision()) + 1
      let result: T
      try {
        result = write()
      } catch (error) {
        if (reset && contactsCleared()) await commitRevision(db, next, true)
        throw error
      }
      try {
        localStorage.setItem(revisionKey, String(next))
      } catch (error) {
        if (!reset || !contactsCleared()) throw error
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
