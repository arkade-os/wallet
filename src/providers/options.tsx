import { ReactElement, ReactNode, createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import BackupIcon from '../icons/Backup'
import CurrencyIcon from '../icons/CurrencyIcon'
import InfoIcon from '../icons/Info'
import NotificationIcon from '../icons/Notification'
import ResetIcon from '../icons/Reset'
import NotesIcon from '../icons/Notes'
import VtxosIcon from '../icons/Vtxos'
import ServerIcon from '../icons/Server'
import LogsIcon from '../icons/Logs'
import SupportIcon from '../icons/Support'
import { SettingsOptions, SettingsSections } from '../lib/types'
import { isButtonBack, subNavHandler } from './navigation'
import CogIcon from '../icons/Cog'
import LockIcon from '../icons/Lock'
import PuzzleIcon from '../icons/Puzzle'
import CoinsIcon from '../icons/Coins'
import HashIcon from '../icons/Hash'
import SolverIcon from '@/icons/Solver'
import GlobeOutlineIcon from '@/icons/GlobeOutline'
import BoltOutlineIcon from '@/icons/BoltOutline'
import UsersRound from '../icons/UsersRound'
import HardwareWalletIcon from '../icons/HardwareWallet'
import { WalletContext } from './wallet'

export interface Option {
  icon: ReactElement
  option: SettingsOptions
  section: SettingsSections
}

const allOptions: Option[] = [
  {
    icon: <UsersRound />,
    option: SettingsOptions.Contacts,
    section: SettingsSections.General,
  },
  {
    icon: <CoinsIcon />,
    option: SettingsOptions.ArkadeMint,
    section: SettingsSections.Advanced,
  },
  {
    icon: <LockIcon />,
    option: SettingsOptions.Password,
    section: SettingsSections.Advanced,
  },
  {
    icon: <VtxosIcon />,
    option: SettingsOptions.Vtxos,
    section: SettingsSections.Advanced,
  },
  {
    icon: <HashIcon />,
    option: SettingsOptions.Contracts,
    section: SettingsSections.Advanced,
  },
  {
    icon: <LogsIcon />,
    option: SettingsOptions.Logs,
    section: SettingsSections.Advanced,
  },
  {
    icon: <ServerIcon />,
    option: SettingsOptions.Operator,
    section: SettingsSections.Advanced,
  },
  {
    icon: <SolverIcon />,
    option: SettingsOptions.Solvers,
    section: SettingsSections.Advanced,
  },
  {
    icon: <BoltOutlineIcon />,
    option: SettingsOptions.Lnurl,
    section: SettingsSections.Advanced,
  },
  {
    icon: <NotesIcon />,
    option: SettingsOptions.Cash,
    section: SettingsSections.General,
  },
  {
    icon: <CurrencyIcon />,
    option: SettingsOptions.Currency,
    section: SettingsSections.General,
  },
  {
    icon: <CogIcon />,
    option: SettingsOptions.Display,
    section: SettingsSections.General,
  },
  {
    icon: <NotificationIcon />,
    option: SettingsOptions.Notifications,
    section: SettingsSections.General,
  },
  {
    icon: <GlobeOutlineIcon />,
    option: SettingsOptions.Language,
    section: SettingsSections.General,
  },
  {
    icon: <NotesIcon />,
    option: SettingsOptions.Notes,
    section: SettingsSections.General,
  },
  {
    icon: <InfoIcon />,
    option: SettingsOptions.About,
    section: SettingsSections.General,
  },
  {
    icon: <SupportIcon />,
    option: SettingsOptions.Support,
    section: SettingsSections.General,
  },
  {
    icon: <PuzzleIcon />,
    option: SettingsOptions.Advanced,
    section: SettingsSections.General,
  },
  {
    icon: <HardwareWalletIcon />,
    option: SettingsOptions.Signer,
    section: SettingsSections.Security,
  },
  {
    icon: <BackupIcon />,
    option: SettingsOptions.Backup,
    section: SettingsSections.Security,
  },
  {
    icon: <LockIcon />,
    option: SettingsOptions.Lock,
    section: SettingsSections.Security,
  },
  {
    icon: <ResetIcon />,
    option: SettingsOptions.Reset,
    section: SettingsSections.Security,
  },
  {
    icon: <></>,
    option: SettingsOptions.BitcoinUnit,
    section: SettingsSections.Display,
  },
  {
    icon: <></>,
    option: SettingsOptions.Haptics,
    section: SettingsSections.Display,
  },
  {
    icon: <></>,
    option: SettingsOptions.Theme,
    section: SettingsSections.Display,
  },
]

export interface SectionResponse {
  section: SettingsSections
  options: Option[]
}

export const options = allOptions.filter((row) => row.option !== SettingsOptions.Signer)
const softwareOnly = [SettingsOptions.Cash, SettingsOptions.Lock, SettingsOptions.Password, SettingsOptions.Lnurl]
const hardwareOptions = allOptions.filter((row) => !softwareOnly.includes(row.option))

export function useWalletOptions() {
  const { wallet } = useContext(WalletContext)
  return wallet.signer ? hardwareOptions : options
}

export type SettingsDirection = 'forward' | 'back' | 'none'

interface OptionsContextProps {
  direction: SettingsDirection
  option: SettingsOptions
  options: Option[]
  goBack: () => void
  setOption: (o: SettingsOptions) => void
  validOptions: () => SectionResponse[]
}

export const OptionsContext = createContext<OptionsContextProps>({
  direction: 'forward',
  option: SettingsOptions.Menu,
  options: [],
  goBack: () => {},
  setOption: () => {},
  validOptions: () => [],
})

export const OptionsProvider = ({ children }: { children: ReactNode }) => {
  const available = useWalletOptions()
  const [option, setOption] = useState(SettingsOptions.Menu)
  const [direction, setDirection] = useState<SettingsDirection>('forward')

  const optionRef = useRef(SettingsOptions.Menu)
  const historyDepth = useRef(0)
  // Like NavigationProvider's backStack, but for options within Settings
  // (e.g. Lock → Password → back lands on Lock)
  const optionBackStack = useRef<SettingsOptions[]>([])

  const optionSection = (opt: SettingsOptions): SettingsSections => {
    return allOptions.find((o) => o.option === opt)?.section || SettingsSections.General
  }

  const getParentOption = (current: SettingsOptions): SettingsOptions => {
    const section = optionSection(current)
    return section === SettingsSections.Advanced
      ? SettingsOptions.Advanced
      : section === SettingsSections.Display
        ? SettingsOptions.Display
        : SettingsOptions.Menu
  }

  // Internal goBack — called by popstate handler via subNavHandler, does NOT touch browser history
  const internalGoBack = useCallback((fromButton: boolean) => {
    setDirection(fromButton ? 'back' : 'none')
    // Defensive guard, not a routine path: every non-Menu option is reached via
    // navigateToOption (which pushes) and every reset clears the stack together
    // with historyDepth, so the stack can't run dry while canGoBack() is true.
    // If that invariant ever breaks, fall back to the section parent.
    const target = optionBackStack.current.pop() ?? getParentOption(optionRef.current)
    if (historyDepth.current > 0) historyDepth.current--
    optionRef.current = target
    setOption(target)
  }, [])

  const navigateToOption = useCallback((o: SettingsOptions) => {
    if (o === SettingsOptions.Menu) {
      // Reset to menu — don't push history (caller handles history cleanup)
      historyDepth.current = 0
      optionBackStack.current = []
      optionRef.current = SettingsOptions.Menu
      setDirection('back')
      setOption(SettingsOptions.Menu)
      return
    }
    setDirection('forward')
    history.pushState({}, '', '')
    historyDepth.current++
    optionBackStack.current.push(optionRef.current)
    optionRef.current = o
    setOption(o)
  }, [])

  // Public goBack — called by back button in Settings header
  const goBack = useCallback(() => {
    if (optionRef.current !== SettingsOptions.Menu) {
      isButtonBack.current = true
      history.back() // triggers popstate → NavigationProvider delegates to internalGoBack
    }
  }, [])

  // Register with sub-nav handler so NavigationProvider can coordinate
  useEffect(() => {
    subNavHandler.canGoBack = () => optionRef.current !== SettingsOptions.Menu
    subNavHandler.goBack = (fromButton: boolean) => internalGoBack(fromButton)
    subNavHandler.getDepth = () => historyDepth.current
    subNavHandler.reset = () => {
      historyDepth.current = 0
      optionBackStack.current = []
      optionRef.current = SettingsOptions.Menu
      setOption(SettingsOptions.Menu)
    }
    return () => {
      subNavHandler.canGoBack = () => false
      subNavHandler.goBack = () => {}
      subNavHandler.getDepth = () => 0
      subNavHandler.reset = () => {}
    }
  }, [internalGoBack])

  const validOptions = (): SectionResponse[] => {
    return [SettingsSections.General, SettingsSections.Security].map((section) => ({
      section,
      options: available.filter((o) => o.section === section),
    }))
  }

  return (
    <OptionsContext.Provider
      value={{
        direction,
        option,
        options: available,
        goBack,
        setOption: navigateToOption,
        validOptions,
      }}
    >
      {children}
    </OptionsContext.Provider>
  )
}
