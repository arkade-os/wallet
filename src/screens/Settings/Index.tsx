import { lazy, Suspense, useContext } from 'react'
import Lock from './Lock'
import Notifications from './Notifications'
import Backup from './Backup'
import Reset from './Reset'
import About from './About'
import Vtxos from './Vtxos'
import NotesForm from '../Wallet/Notes/Form'
import Operator from './Operator'
import Support from './Support'
import { OptionsContext, useWalletOptions } from '../../providers/options'
import { WalletContext } from '../../providers/wallet'
import SettingsMenu from './Menu'
import Logs from './Logs'
import { SettingsOptions } from '../../lib/types'
import Advanced from './Advanced'
import Display from './Display'
import Theme from './Theme'
import Currency from './Currency'
import BitcoinUnit from './BitcoinUnit'
import Password from './Password'
import SettingsPageTransition from '../../components/SettingsPageTransition'
import Haptics from './Haptics'
import Contracts from './Contracts'
import Solvers from './Solvers'
import LanguageSettings from './Language'
import Lnurl from './Lnurl'
import Cash from '../Wallet/Cash/Index'
import Contacts from './Contacts'
import LoadingLogo from '../../components/LoadingLogo'

const Signer = lazy(() => import('./Signer'))

function SettingsContent({ option }: { option: SettingsOptions }): JSX.Element {
  const { wallet, signerLink } = useContext(WalletContext)
  const options = useWalletOptions()
  if (option !== SettingsOptions.Menu && !options.some((row) => row.option === option)) return <SettingsMenu />
  switch (option) {
    case SettingsOptions.Menu:
      return <SettingsMenu />
    case SettingsOptions.Contacts:
      return <Contacts />
    case SettingsOptions.About:
      return <About />
    case SettingsOptions.Advanced:
      return <Advanced />
    case SettingsOptions.Backup:
      return <Backup />
    case SettingsOptions.Cash:
      return <Cash />
    case SettingsOptions.Contracts:
      return <Contracts />
    case SettingsOptions.BitcoinUnit:
      return <BitcoinUnit />
    case SettingsOptions.Display:
      return <Display />
    case SettingsOptions.Currency:
      return <Currency />
    case SettingsOptions.Haptics:
      return <Haptics />
    case SettingsOptions.Lnurl:
      return <Lnurl />
    case SettingsOptions.Lock:
      return <Lock />
    case SettingsOptions.Logs:
      return <Logs />
    case SettingsOptions.Language:
      return <LanguageSettings />
    case SettingsOptions.Notes:
      return <NotesForm />
    case SettingsOptions.Notifications:
      return <Notifications />
    case SettingsOptions.Password:
      return <Password />
    case SettingsOptions.Reset:
      return <Reset />
    case SettingsOptions.Signer:
      if (!wallet.signer || !signerLink) return <SettingsMenu />
      return (
        <Suspense fallback={<LoadingLogo />}>
          <Signer record={wallet.signer} link={signerLink} />
        </Suspense>
      )
    case SettingsOptions.Operator:
      return <Operator />
    case SettingsOptions.Support:
      return <Support />
    case SettingsOptions.Solvers:
      return <Solvers />
    case SettingsOptions.Theme:
      return <Theme />
    case SettingsOptions.Vtxos:
      return <Vtxos />
    default:
      return <></>
  }
}

export default function Settings() {
  const { option, direction } = useContext(OptionsContext)

  return (
    <SettingsPageTransition direction={direction} optionKey={String(option)}>
      <SettingsContent option={option} />
    </SettingsPageTransition>
  )
}
