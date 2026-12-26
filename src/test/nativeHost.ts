import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { vi } from 'vitest'

type Args = { key: string; value: string; namespace: string; sql: string; values: SQLInputValue[] }

/** Stands in for the native host, with its vault and its wallet databases in memory. */
export function installNativeHost() {
  const vault = new Map<string, string>()
  const databases = new Map<string, DatabaseSync>()
  const files: string[] = []
  const refused: string[] = []
  const database = (namespace: string) => {
    if (!databases.has(namespace)) databases.set(namespace, new DatabaseSync(':memory:'))
    return databases.get(namespace)!
  }
  const invoke = vi.fn(async (command: string, args?: Args): Promise<unknown> => {
    const { key, value, namespace, sql, values } = args ?? ({} as Args)
    const name = command.split('|')[1]
    // Tauri hands an error of the host over as a bare string.
    if (refused.includes(name)) throw refused.splice(refused.indexOf(name), 1) && 'UNAVAILABLE'
    switch (name) {
      case 'secret_get':
        return vault.get(key) ?? null
      case 'secret_set':
        return void vault.set(key, value)
      case 'secret_remove':
        return void vault.delete(key)
      case 'import_backup':
        return files.shift()
      case 'run':
        return void database(namespace)
          .prepare(sql)
          .run(...values)
      case 'all':
        return database(namespace)
          .prepare(sql)
          .all(...values)
      case 'erase':
        return databases.clear()
    }
  })
  Object.assign(window, { __ARKADE_NATIVE__: { version: 1, platform: 'desktop' }, __TAURI__: { core: { invoke } } })
  return {
    vault,
    databases,
    /** What the file picker returns, one after the other. */
    files,
    invoke,
    /** Lets the next call of a command fail. */
    refuse: (name: string) => void refused.push(name),
  }
}

export const removeNativeHost = () => Object.assign(window, { __ARKADE_NATIVE__: undefined, __TAURI__: undefined })
