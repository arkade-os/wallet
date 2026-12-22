import { useContext } from 'react'
import { toast } from '../components/Toast'
import { consoleError } from '../lib/logs'
import { ConnectContext } from '../providers/connect'
import { useTranslation } from '../providers/language'

/** Says "Disconnected" only once the end of the connection is stored. */
export function useDisconnect() {
  const { disconnect } = useContext(ConnectContext)
  const { t } = useTranslation()
  return async (app: string): Promise<void> => {
    try {
      await disconnect(app)
      toast(t('connect.disconnected'), { duration: 5000 })
    } catch (err) {
      consoleError(err, 'failed to disconnect an app')
      toast(t('connect.disconnectFailed'), { duration: 5000 })
    }
  }
}
