import { Config } from '@/lib/types'
import { Contact, readContacts, startContactRestore, withoutRequestKeys } from '@/lib/contacts'
import { ConfigContext } from './config'
import { consoleError } from '@/lib/logs'
import { isExecutorEnabled } from '@/lib/constants'
import { BackupEvent, NostrStorage } from '@/lib/nostr'
import { readSolverCards, saveSolverCards } from '@/lib/solverCards'
import { LocalCardInput } from '@arkade-os/solver-discovery'
import { createContext, useContext, useRef, type ReactNode } from 'react'
import { mergeCash, type CashRecord } from '../lib/arkadeCashTransfer'
import { mergeBackupSnapshots } from '../lib/cashBackup'
import { hex } from '@scure/base'

type CashSnapshot = {
  records: CashRecord[]
  updatedAt: number
}

type NostrStorageData = {
  config?: Config
  contacts?: Contact[]
  contactsSplitVersion?: 1
  solverCards?: LocalCardInput[]
  cash?: CashSnapshot
}

export type PartialRestore = { retryContacts: (() => Promise<boolean>) | null }

type BackupContextProps = {
  backupAndUpdateConfig: (config: Config) => void
  backupConfig: (config: Config, force?: boolean) => Promise<void>
  backupContacts: (contacts: Contact[], configOverride?: Config) => Promise<void>
  backupSolverCards: (solverCards: LocalCardInput[], configOverride?: Config) => Promise<void>
  fullBackup: (config: Config) => Promise<void>
  initialiseNostrBackup: (key: Uint8Array) => void
  restore: (key: Uint8Array) => Promise<void | PartialRestore>
  getCashRecords?: () => CashRecord[]
  backupCashRecords?: (records: CashRecord[], config?: Config) => Promise<void>
}

export const BackupContext = createContext<BackupContextProps>({
  backupAndUpdateConfig: () => {},
  backupConfig: async () => {},
  backupContacts: async () => {},
  backupSolverCards: async () => {},
  fullBackup: async () => {},
  initialiseNostrBackup: () => {},
  restore: async () => {},
  getCashRecords: () => [],
  backupCashRecords: async () => {},
})

export function BackupProvider({ children }: { children: ReactNode }) {
  const { config, updateConfig } = useContext(ConfigContext)
  const storage = useRef<NostrStorage | null>(null)
  const restoreAttempt = useRef(0)
  const configRef = useRef(config)
  const cashRecords = useRef<CashRecord[]>([])
  const cashKey = useRef<string>()
  configRef.current = config

  const initialiseNostrBackup = (key: Uint8Array) => {
    try {
      const nextKey = hex.encode(key)
      if (cashKey.current && cashKey.current !== nextKey) cashRecords.current = []
      cashKey.current = nextKey
      storage.current = new NostrStorage(key)
      restoreAttempt.current++
    } catch (err) {
      consoleError(err, 'Failed to initialize Nostr backup')
    }
  }

  const backupConfig = async (next: Config, force = false) => {
    if (!next.nostrBackup && !force) return
    await storage.current?.save(JSON.stringify({ config: next } satisfies NostrStorageData))
  }

  const backupAndUpdateConfig = (next: Config) => {
    void backupConfig(next).catch((err) => consoleError(err, 'Backup config failed'))
    updateConfig(next)
  }

  const backupContacts = async (contacts: Contact[], configOverride?: Config) => {
    if (!(configOverride ?? configRef.current).nostrBackup) return
    await storage.current?.save(
      JSON.stringify({ contacts: withoutRequestKeys(contacts), contactsSplitVersion: 1 } satisfies NostrStorageData),
    )
  }

  const backupSolverCards = async (solverCards: LocalCardInput[], configOverride?: Config) => {
    if (!(configOverride ?? configRef.current).nostrBackup) return
    await storage.current?.save(JSON.stringify({ solverCards } satisfies NostrStorageData))
  }

  const backupCashRecords = async (records: CashRecord[], override?: Config) => {
    cashRecords.current = records
    if (!(override ?? configRef.current).nostrBackup) return
    const snapshot = { records, updatedAt: Math.floor(Date.now() / 1000) }
    await storage.current?.save(JSON.stringify({ cash: snapshot } satisfies NostrStorageData))
  }

  const fullBackup = async (next: Config) => {
    await backupConfig(next)
    await backupContacts(readContacts(), next)
    await backupCashRecords(cashRecords.current, next)
    await backupSolverCards(readSolverCards(), next)
  }

  const loadData = async (provider: NostrStorage): Promise<NostrStorageData> => {
    const loaded: NostrStorageData = {}
    const snapshots: CashSnapshot[] = []
    const events = await provider.load()
    const sortKey = (event: BackupEvent) => Math.min(event.created_at, event.receivedAt)
    const sorted = events.sort((a, b) => sortKey(a) - sortKey(b) || a.id.localeCompare(b.id))

    for (const event of sorted) {
      if (!event.content) continue

      let data: NostrStorageData | null = null
      try {
        data = JSON.parse(event.content) as NostrStorageData
      } catch (err) {
        consoleError(err, 'Failed to parse Nostr backup event')
        continue
      }
      if (!data) continue

      if (data.config) loaded.config = data.config
      if (Array.isArray(data.contacts)) {
        loaded.contacts = data.contacts
        loaded.contactsSplitVersion = data.contactsSplitVersion
      }
      if (data.solverCards) loaded.solverCards = data.solverCards
      if (data.cash?.records) {
        snapshots.push({
          records: data.cash.records,
          updatedAt: data.cash.updatedAt ?? event.created_at,
        })
      }
    }

    if (snapshots.length) {
      loaded.cash = { records: mergeBackupSnapshots(snapshots.map((cash) => ({ cash }))), updatedAt: 0 }
    }
    return loaded
  }

  const restore = async (key: Uint8Array) => {
    const incoming = new NostrStorage(key)
    const attempt = ++restoreAttempt.current
    const active = () => attempt === restoreAttempt.current
    const restoreContacts = startContactRestore(active)
    const data = await loadData(incoming)
    if (!active()) return

    if (data.config) {
      updateConfig({ ...data.config, operatorUrl: configRef.current.operatorUrl, executor: isExecutorEnabled() })
    }
    let partial: PartialRestore | undefined
    const split = data.contactsSplitVersion === 1
    if (data.contacts && !(await restoreContacts?.(data.contacts, split))) {
      console.error('Failed to restore contacts')
      const contacts = withoutRequestKeys(data.contacts)
      partial = { retryContacts: restoreContacts ? () => restoreContacts(contacts, split) : null }
    }
    if (!active()) return
    if (data.solverCards) {
      try {
        saveSolverCards(data.solverCards)
      } catch {
        console.error('Failed to restore solver cards')
      }
    }
    if (data.cash?.records) {
      cashRecords.current = mergeCash(cashRecords.current, data.cash.records)
    }

    storage.current = incoming
    return partial
  }

  return (
    <BackupContext.Provider
      value={{
        backupConfig,
        backupContacts,
        backupSolverCards,
        backupAndUpdateConfig,
        fullBackup,
        initialiseNostrBackup,
        restore,
        getCashRecords: () => cashRecords.current,
        backupCashRecords,
      }}
    >
      {children}
    </BackupContext.Provider>
  )
}
