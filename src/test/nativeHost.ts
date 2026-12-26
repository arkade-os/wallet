import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { vi } from 'vitest'

type Args = { key: string; value: string; namespace: string; sql: string; values: SQLInputValue[] }

/** Stands in for the native host, with its vault and its wallet databases in memory. */
export function installNativeHost() {
  const vault = new Map<string, string>()
  const databases = new Map<string, DatabaseSync>()
  const database = (namespace: string) => {
    if (!databases.has(namespace)) databases.set(namespace, new DatabaseSync(':memory:'))
    return databases.get(namespace)!
  }
  const invoke = vi.fn(async (command: string, { key, value, namespace, sql, values }: Args): Promise<unknown> => {
    switch (command) {
      case 'plugin:wallet|secret_get':
        return vault.get(key) ?? null
      case 'plugin:wallet|secret_set':
        return void vault.set(key, value)
      case 'plugin:wallet|secret_remove':
        return void vault.delete(key)
      case 'plugin:wallet-sql|run':
        return void database(namespace)
          .prepare(sql)
          .run(...values)
      case 'plugin:wallet-sql|all':
        return database(namespace)
          .prepare(sql)
          .all(...values)
    }
  })
  Object.assign(window, { __ARKADE_NATIVE__: { version: 1, platform: 'desktop' }, __TAURI__: { core: { invoke } } })
  return { vault, databases, invoke }
}

export const removeNativeHost = () => Object.assign(window, { __ARKADE_NATIVE__: undefined, __TAURI__: undefined })
