import { ReactNode, createContext, useEffect, useState } from 'react'
import { readConfigFromStorage, saveConfigToStorage } from '../lib/storage'
import { defaultOperatorUrl, devOperatorUrl, envOperatorUrl, isExecutorEnabled } from '../lib/constants'
import { Config, Currencies, Themes, Unit } from '../lib/types'
import { normalizeBitcoinUnit } from '../lib/format'
import { setHapticsEnabled } from '../lib/haptics'
import { getCurrency, detectLanguage } from '@/lib/language'
import { setDocumentThemeColor } from '../lib/documentSurface'

const defaultConfig: Config = {
  announcementsSeen: [],
  apps: { assets: { enabled: false } },
  operatorUrl: defaultOperatorUrl(),
  dismissedBanners: [],
  executor: isExecutorEnabled(),
  currency: getCurrency(navigator.language),
  importedAssets: [],
  homeAssetVisibility: {},
  language: detectLanguage(navigator.language),
  haptics: true,
  nostrBackup: false,
  notifications: false,
  pubkey: '',
  receiveViaTokens: false,
  lnurlPrimary: '',
  showBalance: true,
  theme: Themes.Auto,
  unit: Unit.BTC,
  walletMode: 'static',
}

interface ConfigContextProps {
  config: Config
  configLoaded: boolean
  effectiveTheme: Themes.Dark | Themes.Light
  showConfig: boolean
  systemTheme: Themes.Dark | Themes.Light
  toggleShowConfig: () => void
  updateConfig: (c: Config, save?: boolean) => void
  useFiat: boolean
}

export const ConfigContext = createContext<ConfigContextProps>({
  config: defaultConfig,
  configLoaded: false,
  effectiveTheme: Themes.Dark,
  showConfig: false,
  systemTheme: Themes.Dark,
  toggleShowConfig: () => {},
  updateConfig: () => {},
  useFiat: false,
})

const updateDefaultConfig = (config: Partial<Config>): Config => {
  // Ad-hoc merge keeps defaults immutable and documents per-field semantics.
  // Arrays are replaced (not concatenated) and nested objects are rebuilt so we don't
  // leak references between sessions when the stored config is partial.
  const announcementsSeen = Array.isArray(config.announcementsSeen)
    ? config.announcementsSeen
    : defaultConfig.announcementsSeen
  const importedAssets = Array.isArray(config.importedAssets) ? config.importedAssets : defaultConfig.importedAssets
  const homeAssetVisibility = Object.fromEntries(
    Object.entries(config.homeAssetVisibility ?? {}).filter(
      ([id, visible]) => /^[0-9a-f]{68}$/.test(id) && typeof visible === 'boolean',
    ),
  )
  const updatedConfig: Config = {
    ...defaultConfig,
    ...config,
    // No UI sets this: the build flag always wins over a stored value
    executor: isExecutorEnabled(),
    announcementsSeen: [...announcementsSeen],
    importedAssets: [...importedAssets],
    homeAssetVisibility,
    apps: {
      assets: { enabled: config.apps?.assets?.enabled ?? defaultConfig.apps.assets.enabled },
    },
    currency:
      config.currency ??
      (config.currencyDisplay === 'Sats only' ? Currencies.BTC : (config.currency ?? defaultConfig.currency)),
    unit: normalizeBitcoinUnit(config.unit as `${Unit}`),
  }
  // Remove deprecated fields if present
  if (updatedConfig.currencyDisplay) delete updatedConfig.currencyDisplay
  if (updatedConfig.fiat) delete updatedConfig.fiat
  return updatedConfig
}

const shouldUseDevEnvOperator = (operatorUrl: string) =>
  import.meta.env.DEV && envOperatorUrl() && operatorUrl === devOperatorUrl

export const resolveTheme = (theme: Themes): Themes.Dark | Themes.Light => {
  if (theme === Themes.Auto) {
    return window?.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? Themes.Dark : Themes.Light
  }
  return theme as Themes.Dark | Themes.Light
}

export const ConfigProvider = ({ children }: { children: ReactNode }) => {
  const [config, setConfig] = useState<Config>(defaultConfig)
  const [configLoaded, setConfigLoaded] = useState(false)
  const [showConfig, setShowConfig] = useState(false)
  const [effectiveTheme, setEffectiveTheme] = useState<Themes.Dark | Themes.Light>(() =>
    resolveTheme(defaultConfig.theme),
  )
  const [systemTheme, setSystemTheme] = useState<Themes.Dark | Themes.Light>(() => resolveTheme(Themes.Auto))

  const toggleShowConfig = () => setShowConfig(!showConfig)

  const applyTheme = (theme: Themes) => {
    const resolved = resolveTheme(theme)
    setEffectiveTheme(resolved)
    const darkPalette = 'palette-dark'
    const root = document.documentElement
    if (resolved === Themes.Dark) root.classList.add(darkPalette)
    else root.classList.remove(darkPalette)

    const themeColor = resolved === Themes.Dark ? '#101010' : '#fff'
    setDocumentThemeColor(themeColor)
  }

  // TODO: the full-object contract is a stale-closure hazard — a caller that
  // spreads an old `config` (captured before storage loaded) silently reverts
  // every field it didn't mean to touch; the post-swap theme reset came from
  // exactly this (see configRef in providers/wallet.tsx for the workaround).
  // If it bites again, switch to partial updates deep-merged onto current
  // state (updateConfig({ apps: ... })) so callers never supply a base.
  const updateConfig = async (incoming: Config, save = true) => {
    // merge with defaults so newly added fields are always present
    const config = updateDefaultConfig(incoming)
    // add protocol to operatorUrl if missing
    if (!config.operatorUrl.startsWith('http://') && !config.operatorUrl.startsWith('https://')) {
      const protocol = config.operatorUrl.startsWith('localhost') ? 'http://' : 'https://'
      config.operatorUrl = protocol + config.operatorUrl
    }
    setConfig(config)
    applyTheme(config.theme)
    setHapticsEnabled(config.haptics)
    if (save) saveConfigToStorage(config)
  }

  useEffect(() => {
    if (configLoaded) return
    if (window.location.hash === '#localhost') {
      defaultConfig.operatorUrl = 'http://localhost:7070'
      window.location.hash = ''
    }
    let config = readConfigFromStorage() ?? { ...defaultConfig }
    // merge with defaults to ensure all fields are present
    config = updateDefaultConfig(config)
    const envUrl = envOperatorUrl()
    if (shouldUseDevEnvOperator(config.operatorUrl) && envUrl) {
      config.operatorUrl = envUrl
    }
    updateConfig(config)
    setConfigLoaded(true)
  }, [configLoaded])

  // always track system theme; apply it when Auto is selected
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
    const handler = () => {
      setSystemTheme(resolveTheme(Themes.Auto))
      if (config.theme === Themes.Auto) applyTheme(Themes.Auto)
    }
    mediaQuery.addEventListener('change', handler)
    return () => mediaQuery.removeEventListener('change', handler)
  }, [config.theme])

  const useFiat = config.currency !== Currencies.BTC

  return (
    <ConfigContext.Provider
      value={{
        config,
        configLoaded,
        effectiveTheme,
        showConfig,
        systemTheme,
        toggleShowConfig,
        updateConfig,
        useFiat,
      }}
    >
      {children}
    </ConfigContext.Provider>
  )
}
