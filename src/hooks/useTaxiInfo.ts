import { useEffect, useState } from 'react'
import { consoleError } from '../lib/logs'
import { boundedFetch, taxiClient, type TaxiInfo } from '@arkade-taxi/client/wallet'

/** A Taxi's terms, read once per URL and shared for 30 s with every other reader, then read again behind them;
 * `refresh` reads them afresh. */
export const useTaxiInfo = (url: string | undefined): { checking: boolean; info?: TaxiInfo; refresh: () => void } => {
  const [read, setRead] = useState<{ url: string; generation: number; info?: TaxiInfo }>()
  const [generation, setGeneration] = useState(0)
  const refresh = () => setGeneration((current) => current + 1)
  useEffect(() => {
    if (!url) {
      setRead(undefined)
      return
    }
    return taxiClient(url, boundedFetch).observeInfo((info) => setRead({ url, generation, info }), {
      fresh: generation > 0,
      onError: (error) => consoleError(error, 'cannot read the Taxi'),
    })
  }, [url, generation])
  if (!url) return { checking: false, refresh }
  return read?.url === url && read.generation === generation
    ? { checking: false, info: read.info, refresh }
    : { checking: true, refresh }
}
