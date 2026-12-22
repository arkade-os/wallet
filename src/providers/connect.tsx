import { createContext } from 'react'
import type { AppConnection, AppPayment, AppRequest, Pairing } from '../lib/connect/types'

export interface ConnectContextProps {
  /** False: switched off in this build. Settings hides the entry, and a connect link says so. */
  enabled: boolean
  /** Which tab answers the apps. `none`: the wallet is locked, or the browser cannot limit this to one tab. */
  host: 'this-tab' | 'other-tab' | 'none'
  apps: AppConnection[]
  payments: AppPayment[]
  /** Ids of the connections that reach a relay right now. */
  online: ReadonlySet<string>
  /** Requests are dropped until the clock of this device is right. */
  clockWrong: boolean
  /** Oldest first. A finished request stays until `dismiss`. */
  requests: AppRequest[]
  pairing?: Pairing
  /** Opens the connect page. False if the text is not a connect link. */
  openLink: (text: string) => boolean
  /** The user's yes, also for another attempt after `failed`. The connections in `replace` end once the new one works. */
  connect: (replace: string[]) => void
  leavePairing: () => void
  answer: (request: string, approved: boolean) => void
  dismiss: (request: string) => void
  disconnect: (app: string) => Promise<void>
  /** Without a time: listen to the app again. */
  mute: (app: string, until?: number) => void
}

export const ConnectContext = createContext<ConnectContextProps>({
  enabled: false,
  host: 'none',
  apps: [],
  payments: [],
  online: new Set(),
  clockWrong: false,
  requests: [],
  openLink: () => false,
  connect: () => {},
  leavePairing: () => {},
  answer: () => {},
  dismiss: () => {},
  disconnect: async () => {},
  mute: () => {},
})
