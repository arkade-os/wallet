/** jsdom has no IndexedDB. This is one object store of it, and it survives `localStorage.clear()`. */
export const disk = new Map<IDBValidKey, unknown>()

const request = (result: unknown) => {
  const it = { result } as IDBRequest
  setTimeout(() => it.onsuccess?.(new Event('success')))
  return it
}

/** For `openDatabase` of the SDK. */
export const openFakeDatabase = async () => ({
  transaction: () => {
    const it = {
      objectStore: () => ({
        put: (value: unknown, key: IDBValidKey) => void disk.set(key, value),
        get: (key: IDBValidKey) => request(disk.get(key)),
        clear: () => disk.clear(),
      }),
    } as unknown as IDBTransaction
    setTimeout(() => it.oncomplete?.(new Event('complete')))
    return it
  },
})
