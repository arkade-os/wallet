import { useEffect, useState } from 'react'
import { consoleError } from '../lib/logs'
import { boundedFetch, taxiClient, type TaxiInfo } from '../lib/receiverTaxi'

/** A Taxi's terms, read once per URL and shared for 30 s with every other reader, then read again behind them;
 * `refresh` reads them afresh. */
export const useTaxiInfo = (url: string | undefined): { checking: boolean; info?: TaxiInfo; refresh: () => void } => {
  const [read, setRead] = useState<{ url: string; generation: number; info?: TaxiInfo }>()
  const [generation, setGeneration] = useState(0)
  const refresh = () => setGeneration((current) => current + 1)
  useEffect(() => {
    if (!url) return
    let active = true
    const opened = Date.now()
    const client = taxiClient(url, boundedFetch)
    const readInfo = async (maxAgeMs: number) => {
      try {
        return await client.info({ maxAgeMs })
      } catch (error) {
        consoleError(error, 'cannot read the Taxi')
        return undefined
      }
    }
    readInfo(generation ? 0 : 30_000).then(async (info) => {
      if (!active) return
      setRead({ url, generation, info })
      if (generation) return
      // Reuses only a read started since this one opened.
      const fresh = await readInfo(Date.now() - opened + 1)
      if (active && fresh && JSON.stringify(fresh) !== JSON.stringify(info)) setRead({ url, generation, info: fresh })
    })
    return () => {
      active = false
    }
  }, [url, generation])
  if (!url) return { checking: false, refresh }
  return read?.url === url && read.generation === generation
    ? { checking: false, info: read.info, refresh }
    : { checking: true, refresh }
}
