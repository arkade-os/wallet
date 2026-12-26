import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { HostView, startHost } from '../lib/connect/host'
import type { WalletState } from '../lib/connect/requests'
import { clearPendingLink, connectLink, onLateLink, pendingLink } from '../lib/connect/links'
import { fromRuntimeEnv } from '../lib/constants'
import type { AppConnection, AppPayment, AppRequest, Pairing } from '../lib/connect/types'
import { DevModeContext } from './devMode'
import { NavigationContext, Pages } from './navigation'
import { OperatorContext } from './operator'
import { WalletContext } from './wallet'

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

const initial: ConnectContextProps = {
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
}

export const ConnectContext = createContext<ConnectContextProps>(initial)

type Host = ReturnType<typeof startHost>

export function ConnectProvider({ children }: { children: ReactNode }) {
  const { devMode } = useContext(DevModeContext)
  const { navigate, screen } = useContext(NavigationContext)
  const { operatorInfo } = useContext(OperatorContext)
  const {
    wallet,
    svcWallet,
    connectAccess,
    authState,
    initialized,
    dataReady,
    reloadWallet,
    revalidatingOperator,
    operatorRevalidationFailed,
  } = useContext(WalletContext)
  const enabled = fromRuntimeEnv(import.meta.env.VITE_CONNECT_ENABLED) === 'true' || devMode
  const unlocked = authState === 'authenticated' && initialized
  const pubkey = wallet.pubkey
  const { network, signerPubkey, url } = operatorInfo
  const active = Boolean(
    enabled &&
      unlocked &&
      dataReady &&
      svcWallet &&
      pubkey &&
      signerPubkey &&
      network &&
      wallet.network === network &&
      (!wallet.operatorUrl || wallet.operatorUrl === url) &&
      connectAccess,
  )
  const state = useRef<WalletState>()
  const host = useRef<Host>()
  const [view, setView] = useState<HostView>(initial)
  const [failed, setFailed] = useState(false)
  const [link, setLink] = useState<string>()
  const supported = typeof navigator.locks?.request === 'function' && typeof BroadcastChannel === 'function'

  state.current =
    active && svcWallet && pubkey
      ? {
          wallet: svcWallet,
          operator: operatorInfo,
          pubkey,
          ready: dataReady && !operatorInfo.unreachable && !revalidatingOperator && !operatorRevalidationFailed,
          reload: () => reloadWallet(),
        }
      : undefined

  useEffect(() => {
    if (!active || !connectAccess || !supported) return
    let disposed = false
    setFailed(false)
    void import('../lib/connect/host')
      .then(({ startHost }) => {
        if (disposed || connectAccess.signal.aborted) return
        host.current = startHost(
          connectAccess,
          () => {
            if (!state.current || disposed || connectAccess.signal.aborted) throw new Error('Wallet closed')
            return state.current
          },
          setView,
        )
      })
      .catch(() => {
        if (!disposed) setFailed(true)
      })
    return () => {
      disposed = true
      host.current?.close()
      host.current = undefined
      setView(initial)
    }
  }, [active, connectAccess, supported, network, signerPubkey, url, pubkey])

  const openLink = useCallback((text: string) => {
    const raw = connectLink(text)
    if (!raw) return false
    setLink(raw)
    return true
  }, [])

  useEffect(() => {
    if (
      !unlocked ||
      !dataReady ||
      [
        Pages.Init,
        Pages.InitConnect,
        Pages.InitRestore,
        Pages.InitPassword,
        Pages.InitSuccess,
        Pages.Unlock,
        Pages.Loading,
        Pages.InAppBrowser,
        Pages.Unavailable,
      ].includes(screen)
    )
      return
    const open = (raw: string) => {
      clearPendingLink()
      setLink(raw)
      if (screen !== Pages.Connect) navigate(Pages.Connect)
    }
    const launch = pendingLink()
    if (launch) open(launch)
    return onLateLink(open)
  }, [unlocked, dataReady, screen, navigate])

  useEffect(() => {
    if (!link) return
    if (active && supported && !failed && !host.current) return
    if (host.current) host.current.open(link)
    else {
      const problem = !enabled ? 'off' : failed ? 'storage' : !supported || !connectAccess ? 'host' : 'operator'
      setView({ ...initial, pairing: { step: 'refused', problem } })
    }
    setLink(undefined)
  }, [link, enabled, active, supported, failed, connectAccess, view.host])

  return (
    <ConnectContext.Provider
      value={{
        ...view,
        enabled,
        openLink,
        connect: (replace) => void host.current?.connect(replace),
        leavePairing: () => {
          setLink(undefined)
          if (host.current) host.current.leavePairing()
          else setView(initial)
        },
        answer: (id, yes) => host.current?.answer(id, yes),
        dismiss: (id) => host.current?.dismiss(id),
        disconnect: async (id) => {
          if (!host.current) throw new Error('Wallet closed')
          await host.current.disconnect(id)
        },
        mute: (id, until) => host.current?.mute(id, until),
      }}
    >
      {children}
    </ConnectContext.Provider>
  )
}
