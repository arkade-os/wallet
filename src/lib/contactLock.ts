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

// Chrome can grant the next Web Lock before it delivers the previous writer's localStorage changes.
export async function waitForContactRevision(required: number): Promise<void> {
  if (localRevision() >= required) return
  await new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer)
      window.removeEventListener('storage', check)
    }
    const check = () => {
      if (localRevision() >= required) {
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
}

export async function withContactsLock<T>(write: () => T, { reset = false } = {}): Promise<T> {
  if (!navigator.locks?.request) return write()
  return navigator.locks.request('wallet.contacts', async () => {
    if (!window.indexedDB) return write()
    const db = await openRevisions()
    try {
      const required = await new Promise<number>((resolve, reject) => {
        const request = db.transaction('revisions').objectStore('revisions').get('current')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => resolve(request.result ?? 0)
      })
      if (!reset) await waitForContactRevision(required)
      const next = Math.max(required, localRevision()) + 1
      const result = write()
      localStorage.setItem(revisionKey, String(next))
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('revisions', 'readwrite')
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
        tx.objectStore('revisions').put(next, 'current')
      })
      return result
    } finally {
      db.close()
    }
  })
}
