import { Config } from '@/lib/types'
import { Contact, readContacts, restoreContacts } from '@/lib/contacts'
import { ConfigContext } from './config'
import { consoleError } from '@/lib/logs'
import { isExecutorEnabled } from '@/lib/constants'
import { BackupEvent, NostrStorage } from '@/lib/nostr'
import { readSolverCards, saveSolverCards } from '@/lib/solverCards'
import { LocalCardInput } from '@arkade-os/solver-discovery'
import { ReactNode, createContext, useContext, useEffect, useRef } from 'react'

/**
 * What this wallet backs up to Nostr. Events written by older versions also
 * carry Boltz swap arrays; those keys are simply not read any more — the
 * loader ignores unknown fields, so an old backup still restores its config
 * and solver cards rather than failing.
 */
type NostrStorageData = {
  config?: Config
  contacts?: Contact[]
  // Treat unversioned snapshots as legacy contacts and recents in one list.
  contactsSplitVersion?: 1
  solverCards?: LocalCardInput[]
}

type BackupContextProps = {
  backupAndUpdateConfig: (config: Config) => void
  backupConfig: (config: Config, force?: boolean) => Promise<void>
  backupContacts: (contacts: Contact[], configOverride?: Config) => Promise<void>
  backupSolverCards: (solverCards: LocalCardInput[], configOverride?: Config) => Promise<void>
  fullBackup: (config: Config) => Promise<void>
  initialiseNostrBackup: (secKey: Uint8Array) => void
  restore: (secKey: Uint8Array) => Promise<void>
}

export const BackupContext = createContext<BackupContextProps>({
  backupAndUpdateConfig: () => {},
  backupConfig: async () => {},
  backupContacts: async () => {},
  backupSolverCards: async () => {},
  fullBackup: async () => {},
  initialiseNostrBackup: () => {},
  restore: async () => {},
})

export const BackupProvider = ({ children }: { children: ReactNode }) => {
  const { config, updateConfig } = useContext(ConfigContext)

  const nostrStorage = useRef<NostrStorage | null>(null)

  // restore() awaits the network for up to 10s, so a closed-over config can still
  // be the pre-hydration default by the time it resolves (see wallet.tsx)
  const configRef = useRef(config)
  useEffect(() => {
    configRef.current = config
  }, [config])

  const initialiseNostrBackup = (seckey: Uint8Array) => {
    try {
      nostrStorage.current = new NostrStorage(seckey)
    } catch (err) {
      consoleError(err, 'Failed to initialize NostrStorage:')
    }
  }

  /**
   * backup config to Nostr
   * @param config Config to backup
   */
  const backupConfig = async (config: Config, force = false) => {
    if (!config.nostrBackup && !force) return
    const data: NostrStorageData = { config }
    await nostrStorage.current?.save(JSON.stringify(data))
  }

  /**
   * backup and update config
   * @param config Config to backup and update
   */
  const backupAndUpdateConfig = (config: Config) => {
    backupConfig(config).catch((err) => consoleError(err, 'backupAndUpdateConfig:'))
    updateConfig(config)
  }

  /**
   * backup contacts to Nostr
   * @param contacts Contact[] to backup
   */
  const backupContacts = async (contacts: Contact[], configOverride?: Config) => {
    const effectiveConfig = configOverride ?? config
    if (!effectiveConfig.nostrBackup) return
    const data: NostrStorageData = { contacts, contactsSplitVersion: 1 }
    await nostrStorage.current?.save(JSON.stringify(data))
  }

  /**
   * backup solver cards to Nostr
   * @param solverCards LocalCardInput[] to backup
   */
  const backupSolverCards = async (solverCards: LocalCardInput[], configOverride?: Config) => {
    const effectiveConfig = configOverride ?? config
    if (!effectiveConfig.nostrBackup) return
    const data: NostrStorageData = { solverCards }
    await nostrStorage.current?.save(JSON.stringify(data))
  }

  /**
   * does a full backup of config and solver cards to Nostr
   * @param config
   */
  const fullBackup = async (config: Config) => {
    await backupConfig(config)
    await backupContacts(readContacts(), config)
    await backupSolverCards(readSolverCards(), config)
  }

  /**
   * Restore data from Nostr
   * @param seckey secKey to restore data from Nostr
   */
  const restore = async (seckey: Uint8Array) => {
    const provider = new NostrStorage(seckey)

    const data = (await loadData(provider)) as NostrStorageData

    // a restored wallet registers with the Executor again, which re-watches its boarded coins,
    // unless this build switches the Executor off; the operator stays the locally configured one
    if (data?.config)
      updateConfig({ ...data.config, operatorUrl: configRef.current.operatorUrl, executor: isExecutorEnabled() })

    if (data?.contacts) {
      if (!restoreContacts(data.contacts, data.contactsSplitVersion === 1)) {
        consoleError(new Error('Failed to save contacts'), 'failed to restore contacts')
      }
    }

    if (data?.solverCards) {
      try {
        saveSolverCards(data.solverCards)
      } catch (err) {
        consoleError(err, 'failed to restore solver cards')
      }
    }
  }

  /**
   * Initially data was saved in a unique event, until we reached the size limit.
   * Now we can have multiple events, so we need to load and merge them.
   * Events are sorted to have a deterministic order.
   * The map in swaps is used to avoid duplicates and use the latest data.
   * @returns Data stored on Nostr
   */
  const loadData = async (provider?: NostrStorage): Promise<NostrStorageData> => {
    const nostrProvider = provider ?? nostrStorage.current

    if (!nostrProvider) return { config: undefined, solverCards: [] }

    const loaded = {
      contacts: undefined as Contact[] | undefined,
      contactsSplitVersion: undefined as 1 | undefined,
      config: null as Config | null,
      solverCards: [] as LocalCardInput[],
    }

    const events = await nostrProvider.load()

    // An event ranks by the earlier of its own timestamp and its arrival, so its
    // position never depends on a clock we don't control. Ids break ties.
    const sortKey = (e: BackupEvent) => Math.min(e.created_at, e.receivedAt)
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
      if (data.contacts) {
        loaded.contacts = data.contacts
        loaded.contactsSplitVersion = data.contactsSplitVersion
      }
      if (data.solverCards) loaded.solverCards = data.solverCards
    }

    return {
      config: loaded.config ?? undefined,
      solverCards: loaded.solverCards,
      contacts: loaded.contacts,
      contactsSplitVersion: loaded.contactsSplitVersion,
    }
  }

  return (
    <BackupContext.Provider
      value={{
        backupConfig,
        backupContacts,
        backupSolverCards,
        backupAndUpdateConfig,
        initialiseNostrBackup,
        fullBackup,
        restore,
      }}
    >
      {children}
    </BackupContext.Provider>
  )
}
