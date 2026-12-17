import { useEffect, useState } from 'react'
import { consoleError } from '../lib/logs'
import { boundedFetch, taxiClient, type TaxiInfo } from '../lib/receiverTaxi'

/** A Taxi's terms, read once per URL and shared for 30 s with every other reader; `refresh` reads them afresh. */
export const useTaxiInfo = (url: string | undefined): { checking: boolean; info?: TaxiInfo; refresh: () => void } => {
  const [read, setRead] = useState<{ url: string; generation: number; info?: TaxiInfo }>()
  const [generation, setGeneration] = useState(0)
  const refresh = () => setGeneration((current) => current + 1)
  useEffect(() => {
    if (!url) return
    let active = true
    taxiClient(url, boundedFetch)
      .info({ maxAgeMs: generation ? 0 : 30_000 })
      .catch((error) => {
        consoleError(error, 'cannot read the Taxi')
        return undefined
      })
      .then((info) => {
        if (active) setRead({ url, generation, info })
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
