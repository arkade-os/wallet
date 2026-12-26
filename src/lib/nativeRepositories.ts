import type { NetworkName } from '@arkade-os/sdk'
import {
  runInTransaction,
  SQLiteContractRepository,
  SQLiteIntentRepository,
  SQLiteVirtualTxRepository,
  SQLiteWalletRepository,
  type SQLExecutor,
} from '@arkade-os/sdk/repositories/sqlite'
import { invokeHost } from './nativeBridge'

type Options = { network: NetworkName; publicKey: string }

export type NativeRepositories = {
  walletRepository: SQLiteWalletRepository
  contractRepository: SQLiteContractRepository
  intentRepository: SQLiteIntentRepository
  virtualTxRepository: SQLiteVirtualTxRepository
}
type Database = { executor: SQLExecutor; repositories: NativeRepositories }

const databases = new Map<string, Promise<Database>>()

export function nativeRepositoryNamespace({ network, publicKey }: Options): string {
  if (!['bitcoin', 'testnet', 'signet', 'mutinynet', 'regtest'].includes(network))
    throw new Error('Unsupported wallet storage network')
  if (!/^0[23][0-9a-f]{64}$/i.test(publicKey)) throw new Error('Invalid wallet storage public key')
  return `arkade-native-${network}-${publicKey.toLowerCase()}`
}

const storage = <T>(command: string, args: Record<string, unknown>) =>
  invokeHost<T>(`plugin:wallet-sql|${command}`, args)

// The host keeps its connection when the page reloads, and with it a transaction the page left open.
const dropOpenTransaction = (namespace: string) =>
  storage('run', { namespace, sql: 'ROLLBACK', values: [] }).catch(() => undefined)

async function open(namespace: string): Promise<Database> {
  await dropOpenTransaction(namespace)
  const all = <T>(sql: string, values: unknown[] = []) => storage<T[]>('all', { namespace, sql, values })
  const executor: SQLExecutor = {
    run: (sql, values = []) => storage('run', { namespace, sql, values }),
    all,
    get: async <T>(sql: string, values?: unknown[]) => (await all<T>(sql, values))[0],
  }
  return {
    executor,
    // The SDK puts all repositories of one executor in one queue, so none writes into another's transaction.
    repositories: {
      walletRepository: new SQLiteWalletRepository(executor, { walletStateTransactions: true }),
      contractRepository: new SQLiteContractRepository(executor),
      intentRepository: new SQLiteIntentRepository(executor),
      virtualTxRepository: new SQLiteVirtualTxRepository(executor),
    },
  }
}

function database(options: Options): Promise<Database> {
  const namespace = nativeRepositoryNamespace(options)
  let opening = databases.get(namespace)
  if (!opening) {
    opening = open(namespace)
    databases.set(namespace, opening)
  }
  return opening
}

export async function openNativeRepositories(options: Options): Promise<NativeRepositories> {
  return (await database(options)).repositories
}

export async function clearNativeRepositories(options: Options): Promise<void> {
  for (const repository of Object.values(await openNativeRepositories(options))) await repository.clear()
}

/** Deletes the databases of every wallet, also of one whose key the app cannot read. */
export async function eraseNativeDatabases(): Promise<void> {
  await storage('erase', {})
  databases.clear()
}

/** The result is opaque: only the host reads it. */
export async function exportNativeSqlState(options: Options): Promise<string> {
  const { executor } = await database(options)
  let snapshot = ''
  // Queued behind the SDK's writes, so that no half-finished one is in the backup.
  await runInTransaction(executor, async () => {
    snapshot = await storage('snapshot', { namespace: nativeRepositoryNamespace(options) })
  })
  return snapshot
}

export async function validateNativeSqlState(options: Options, snapshot: string): Promise<void> {
  const namespace = nativeRepositoryNamespace(options)
  await dropOpenTransaction(namespace)
  await storage('validate_snapshot', { namespace, snapshot })
}

export async function restoreNativeSqlState(options: Options, snapshot: string): Promise<void> {
  await storage('restore', { namespace: nativeRepositoryNamespace(options), snapshot })
}
