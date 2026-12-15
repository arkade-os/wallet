import { ReactNode, createContext, useContext, useEffect, useState } from 'react'
import { readWalletFromStorage } from '../lib/storage'
import { OperatorInfo as SdkOperatorInfo, ScheduledSession, type ServiceWorkerWallet } from '@arkade-os/sdk'
import { emptyOperatorInfo, getOperatorInfo } from '../lib/operator'
import { ConfigContext } from './config'

export type OperatorInfo = SdkOperatorInfo & {
  unreachable: boolean
  url: string
  retryable?: boolean
  // Set when the server rejected us with BUILD_VERSION_TOO_OLD: the client is
  // too old to talk to this server (it fails even getInfo, so it also reads as
  // `unreachable`). `minBuildVersion` is the server's advertised minimum, if any.
  outdated?: boolean
  minBuildVersion?: string
}

interface OperatorContextProps {
  operatorInfo: OperatorInfo
  calcBestMarketHour: (nextRollOver: number) => ScheduledSession | undefined
  calcNextMarketHour: (nextRollOver: number) => ScheduledSession | undefined
  setOperatorInfo: (info: OperatorInfo) => void
  setOperatorWallet?: (wallet: ServiceWorkerWallet | undefined, url?: string) => void
}

export const OperatorContext = createContext<OperatorContextProps>({
  operatorInfo: emptyOperatorInfo,
  calcBestMarketHour: () => undefined,
  calcNextMarketHour: () => undefined,
  setOperatorInfo: () => {},
})

export const OperatorProvider = ({ children }: { children: ReactNode }) => {
  const { config, configLoaded } = useContext(ConfigContext)

  const [operatorInfo, setOperatorInfo] = useState(emptyOperatorInfo)
  const [operatorWallet, setOperatorWallet] = useState<{ wallet: ServiceWorkerWallet; url: string }>()
  const updateOperatorWallet = (wallet: ServiceWorkerWallet | undefined, url?: string) => {
    setOperatorWallet(wallet && url ? { wallet, url } : undefined)
  }

  useEffect(() => {
    if (!config.operatorUrl || !configLoaded) return
    const url = config.operatorUrl
    let cancelled = false
    let checking = false
    let timer: ReturnType<typeof setTimeout>
    const check = async () => {
      if (checking) return
      checking = true
      clearTimeout(timer)
      const source = operatorWallet?.url === url ? operatorWallet.wallet : undefined
      const info = await getOperatorInfo(url, source).catch(() => ({ ...emptyOperatorInfo, unreachable: true, url }))
      if (cancelled) return
      checking = false
      const wallet = readWalletFromStorage()
      setOperatorInfo((previous) => {
        if (!info.retryable) return info
        if (previous.url === url && previous.signerPubkey) {
          return { ...previous, unreachable: true, retryable: true, serviceStatus: {} }
        }
        const network = wallet?.operatorUrl && wallet.operatorUrl !== url ? '' : wallet?.network
        return { ...info, network: network || '' }
      })
      timer = setTimeout(check, info.unreachable ? 10_000 : 60_000)
    }
    setOperatorInfo((previous) => (previous.url === url ? previous : emptyOperatorInfo))
    void check()
    window.addEventListener('online', check)
    return () => {
      cancelled = true
      clearTimeout(timer)
      window.removeEventListener('online', check)
    }
  }, [config.operatorUrl, configLoaded, operatorWallet])

  /**
   * Calculates the best market hour that fits within the given expiration time.
   * Finds the latest market hour period that can complete before expiration.
   * @param expiration - The expiration timestamp to check against
   * @returns The best market hour with duration, or undefined if none found
   */
  const calcBestMarketHour = (expiration: number): ScheduledSession | undefined => {
    if (!operatorInfo.scheduledSession) return undefined
    let startTime = operatorInfo.scheduledSession.nextStartTime
    if (startTime > expiration) return undefined
    const period = operatorInfo.scheduledSession.period
    if (period <= 0) return undefined
    // a period too small will result in too many iterations,
    // so we limit it to 3600 iterations to prevent performance issues
    const numberOfIterations = (BigInt(Math.trunc(expiration)) - startTime - 1n) / period
    if (numberOfIterations > 3600n) return undefined
    while (startTime + period < expiration) {
      startTime += period
    }
    return {
      ...operatorInfo.scheduledSession,
      nextStartTime: startTime,
      nextEndTime: startTime + operatorInfo.scheduledSession.duration,
    }
  }

  /**
   * Calculates the next market hour if it starts before the expiration time.
   * @param expiration - The expiration timestamp to check against
   * @returns The next market hour with duration, or undefined if it starts after expiration
   */
  const calcNextMarketHour = (expiration: number): ScheduledSession | undefined => {
    if (!operatorInfo.scheduledSession) return undefined
    let startTime = operatorInfo.scheduledSession.nextStartTime
    if (startTime > expiration) return undefined
    return {
      ...operatorInfo.scheduledSession,
      nextStartTime: startTime,
      nextEndTime: startTime + operatorInfo.scheduledSession.duration,
    }
  }

  return (
    <OperatorContext.Provider
      value={{
        operatorInfo,
        calcBestMarketHour,
        calcNextMarketHour,
        setOperatorInfo,
        setOperatorWallet: updateOperatorWallet,
      }}
    >
      {children}
    </OperatorContext.Provider>
  )
}
