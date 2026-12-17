import { useEffect, useState } from 'react'
import { consoleError } from '../lib/logs'
import { boundedFetch, taxiClient, type TaxiInfo } from '../lib/receiverTaxi'

/** A Taxi's terms, read once per URL and shared for 30 s with every other reader of it. */
export const useTaxiInfo = (url: string | undefined): { checking: boolean; info?: TaxiInfo } => {
  const [read, setRead] = useState<{ url: string; info?: TaxiInfo }>()
  useEffect(() => {
    if (!url) return
    let active = true
    taxiClient(url, boundedFetch)
      .info({ maxAgeMs: 30_000 })
      .catch((error) => {
        consoleError(error, 'cannot read the Taxi')
        return undefined
      })
      .then((info) => {
        if (active) setRead({ url, info })
      })
    return () => {
      active = false
    }
  }, [url])
  if (!url) return { checking: false }
  return read?.url === url ? { checking: false, info: read.info } : { checking: true }
}
