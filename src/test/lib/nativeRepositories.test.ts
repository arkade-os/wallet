// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { collectContracts, collectVtxos, type Contract, type ExtendedVirtualCoin } from '@arkade-os/sdk'
import { TaprootControlBlock } from '@scure/btc-signer'
import {
  clearNativeRepositories,
  eraseNativeDatabases,
  exportNativeSqlState,
  nativeRepositoryNamespace,
  openNativeRepositories,
} from '../../lib/nativeRepositories'

type Args = { namespace: string; sql: string; values: SQLInputValue[] }

let id = 0
let sql: DatabaseSync
let failure: ((sql: string, values: unknown[]) => boolean) | undefined
let options: Parameters<typeof openNativeRepositories>[0]
let invoke: ReturnType<typeof vi.fn>

beforeEach(() => {
  sql = new DatabaseSync(':memory:')
  failure = undefined
  options = { network: 'mutinynet', publicKey: `02${(++id).toString(16).padStart(64, '0')}` }
  invoke = vi.fn(async (command: string, args: Args) => {
    if (command.endsWith('|snapshot')) return 'snapshot'
    // Tauri hands an error of the host over as a bare string.
    if (failure?.(args.sql, args.values)) throw 'Injected storage failure'
    const statement = sql.prepare(args.sql)
    if (command.endsWith('|all')) return statement.all(...args.values)
    statement.run(...args.values)
  })
  vi.stubGlobal('window', { __ARKADE_NATIVE__: { version: 1 }, __TAURI__: { core: { invoke } } })
})

afterEach(() => {
  vi.unstubAllGlobals()
  sql.close()
})

const contract: Contract = {
  script: '5120abcd',
  address: 'test-address',
  type: 'vhtlc',
  params: { preimage: 'saved-claim-secret' },
  state: 'active',
  watch: 'awaiting-funds',
  createdAt: 1_700_000_000_000,
  metadata: { retained: ['plugin data'] },
}

function coin(txid = 'a'.repeat(64)): ExtendedVirtualCoin {
  const leaf: ExtendedVirtualCoin['forfeitTapLeafScript'] = [
    TaprootControlBlock.decode(new Uint8Array([0xc0, ...new Uint8Array(32).fill(1)])),
    new Uint8Array([0x51]),
  ]
  return {
    txid,
    vout: 0,
    value: 1234,
    script: '5120' + '01'.repeat(32),
    status: { confirmed: false },
    createdAt: new Date(1_700_000_000_000),
    isSpent: true,
    isUnrolled: false,
    spentBy: 'b'.repeat(64),
    commitmentTxIds: ['c'.repeat(64)],
    expiresAt: new Date(1_800_000_000_000),
    assets: [{ assetId: 'asset', amount: 9_007_199_254_740_993n }],
    extraWitness: [new Uint8Array([1, 2, 3])],
    tapTree: new Uint8Array([4, 5, 6]),
    forfeitTapLeafScript: leaf,
    proofTapLeafScript: leaf,
  }
}

describe('native SQLite repositories', () => {
  it('opens one database per network and wallet', async () => {
    const [first, second] = await Promise.all([openNativeRepositories(options), openNativeRepositories(options)])
    expect(first).toBe(second)
    expect(await first.walletRepository.getWalletState()).toBeNull()
    expect(invoke.mock.calls.every(([, args]) => args.namespace === nativeRepositoryNamespace(options))).toBe(true)
    expect(await openNativeRepositories({ ...options, network: 'bitcoin' })).not.toBe(first)
    expect(() => nativeRepositoryNamespace({ ...options, publicKey: '../outside' })).toThrow('public key')
    expect(() => nativeRepositoryNamespace({ ...options, network: 'unknown' as typeof options.network })).toThrow(
      'network',
    )
  })

  it('keeps the wallet when the page reloads, without what an open transaction had written', async () => {
    const { walletRepository, contractRepository } = await openNativeRepositories(options)
    await walletRepository.saveVtxos('test-address', [coin()])
    await contractRepository.saveContract(contract)
    sql.exec('BEGIN')
    await contractRepository.saveContract({ ...contract, script: '5120ffff' })

    vi.resetModules()
    const reloaded = await (await import('../../lib/nativeRepositories')).openNativeRepositories(options)
    expect(await collectVtxos(reloaded.walletRepository, 'test-address')).toMatchObject([
      { assets: coin().assets, spentBy: coin().spentBy, extraWitness: coin().extraWitness },
    ])
    expect(await collectContracts(reloaded.contractRepository)).toEqual([contract])
    await reloaded.walletRepository.saveVtxos('test-address', [coin('d'.repeat(64))])
    expect(await collectVtxos(reloaded.walletRepository, 'test-address')).toHaveLength(2)
  })

  it('keeps another repository write outside a failed wallet transaction and remains usable', async () => {
    const { walletRepository, contractRepository } = await openNativeRepositories(options)
    const update = (generation: number) =>
      walletRepository.atomicWalletState!.update(() => ({ settings: { generation } }))
    await update(1)
    failure = (query) => query.startsWith('INSERT OR REPLACE INTO ark_wallet_state')
    const [state, saved] = await Promise.allSettled([update(2), contractRepository.saveContract(contract)])
    expect(state).toMatchObject({ status: 'rejected', reason: new Error('Injected storage failure') })
    expect(saved.status).toBe('fulfilled')
    expect(await walletRepository.getWalletState()).toMatchObject({ settings: { generation: 1 } })
    expect(await collectContracts(contractRepository)).toEqual([contract])
    failure = undefined
    await update(3)
    expect(await walletRepository.getWalletState()).toMatchObject({ settings: { generation: 3 } })
  })

  it('takes a backup between two transactions, never inside one', async () => {
    const { atomicWalletState } = (await openNativeRepositories(options)).walletRepository
    const [, snapshot] = await Promise.all([
      atomicWalletState!.update(() => ({ settings: { generation: 1 } })),
      exportNativeSqlState(options),
      atomicWalletState!.update(() => ({ settings: { generation: 2 } })),
    ])
    expect(snapshot).toBe('snapshot')
    const steps = invoke.mock.calls
      .map(([command, args]) => (command.endsWith('|snapshot') ? 'snapshot' : args.sql.split(' ')[0]))
      .filter((step) => ['BEGIN', 'COMMIT', 'snapshot'].includes(step))
    expect(steps.join(' ')).toMatch(/^(BEGIN COMMIT )+BEGIN snapshot COMMIT( BEGIN COMMIT)+$/)
  })

  it('rebuilds every SDK index when reopening a backup with only table definitions', async () => {
    const definitions = (type: string) =>
      sql
        .prepare('SELECT sql FROM sqlite_master WHERE type = ? AND sql IS NOT NULL ORDER BY name')
        .all(type)
        .map((row) => String(row.sql))
    await clearNativeRepositories(options)
    const tables = definitions('table')
    const indexes = definitions('index')
    expect(indexes).toContainEqual(expect.stringMatching(/^CREATE UNIQUE INDEX /))
    expect(definitions('trigger')).toEqual([])

    sql.close()
    sql = new DatabaseSync(':memory:')
    for (const table of tables) sql.exec(table)
    expect(definitions('index')).toEqual([])

    vi.resetModules()
    const restored = await (await import('../../lib/nativeRepositories')).openNativeRepositories(options)
    await restored.walletRepository.getWalletState()
    await collectContracts(restored.contractRepository)
    await restored.intentRepository.getLockedVtxoOutpoints()
    await restored.virtualTxRepository.getVirtualTx('a'.repeat(64))
    expect(definitions('index')).toEqual(indexes)
  })

  it('starts with a new database after the host has erased them all', async () => {
    const { walletRepository } = await openNativeRepositories(options)
    await walletRepository.saveWalletState({ settings: { old: true } })
    invoke.mockImplementationOnce(async (command: string) => {
      expect(command).toBe('plugin:wallet-sql|erase')
      sql = new DatabaseSync(':memory:')
    })
    await eraseNativeDatabases()
    const { walletRepository: created } = await openNativeRepositories(options)
    expect(await created.getWalletState()).toBeNull()
  })

  it('wipes every repository on reset', async () => {
    const native = await openNativeRepositories(options)
    await native.walletRepository.saveWalletState({ settings: { old: true } })
    await native.walletRepository.saveVtxos('test-address', [coin()])
    await native.contractRepository.saveContract(contract)
    await clearNativeRepositories(options)
    expect(await native.walletRepository.getWalletState()).toBeNull()
    expect(await collectVtxos(native.walletRepository, 'test-address')).toEqual([])
    expect(await collectContracts(native.contractRepository)).toEqual([])
  })
})
