import { useEffect } from 'react'
import ReactDOM from 'react-dom/client'
import './tokens.css'
import './app.css'
import './index.css'
import App from './App'
import { OperatorProvider } from './providers/operator'
import { ConfigProvider } from './providers/config'
import { FiatProvider } from './providers/fiat'
import { FlowProvider } from './providers/flow'
import { NavigationProvider } from './providers/navigation'
import { NotificationsProvider } from './providers/notifications'
import { WalletProvider } from './providers/wallet'
import { OptionsProvider } from './providers/options'
import { LimitsProvider } from './providers/limits'
import { NudgeProvider } from './providers/nudge'
import * as Sentry from '@sentry/react'
import { SwapsProvider } from './providers/swaps'
import { beforeSend, scrubBreadcrumb, shouldInitializeSentry } from './lib/sentry'
import { FeesProvider } from './providers/fees'
import { AnnouncementProvider } from './providers/announcements'
import { ToastProvider } from './components/Toast'
import ErrorBoundary from './components/ErrorBoundary'
import { DevModeProvider } from './providers/devMode'
import { AssetsProvider } from './providers/assets'
import { BackupProvider } from './providers/backup'
import { LanguageProvider } from './providers/language'
import { CashProvider } from './providers/cash'
import { ConnectProvider } from './providers/connect'
import { reloadOnWorkerTakeover } from './lib/serviceWorkerTakeover'
import { takeLaunchLink } from './lib/connect/links'

// First of all: error reports and analytics carry the URL.
takeLaunchLink()

// On takeover, not on updatefound: a page reloaded while the new worker still installs boots against the
// old one, which skipWaiting then retires mid-init, leaving "Connecting to service worker" for the 30s timeout.
reloadOnWorkerTakeover(navigator.serviceWorker, () => window.location.reload())

// Initialize Sentry only in production and when DSN is provided
const sentryDsn = import.meta.env.VITE_SENTRY_DSN
if (shouldInitializeSentry(sentryDsn)) {
  Sentry.init({
    dsn: sentryDsn,
    sendDefaultPii: false,
    enableLogs: true,
    ignoreErrors: [/null is not an object.*a\[je\]/i, /translate\.googleapis\.com.*translate_http/],
    denyUrls: [/translate\.google\.com\/translate_a\/element\.js/, /translate\.googleapis\.com/],
    beforeSend,
    beforeBreadcrumb: scrubBreadcrumb,
  })
}

/** Plausible reports the whole URL, and the hash of a launch link can be money: Arkade Cash or a note. The last
 * sibling runs its effect after all the providers before it, and WalletProvider's effect empties the hash. */
const Analytics = () => {
  useEffect(() => {
    if (window.location.hash) return
    const script = document.createElement('script')
    script.src = 'https://plausible.io/js/script.js'
    script.dataset.domain = 'arkade.money'
    document.head.append(script)
  }, [])
  return null
}

const root = ReactDOM.createRoot(document.getElementById('root') as HTMLElement)

root.render(
  // <React.StrictMode>
  <DevModeProvider>
    <NavigationProvider>
      <ConfigProvider>
        <LanguageProvider>
          <BackupProvider>
            <OperatorProvider>
              <AssetsProvider>
                <NotificationsProvider>
                  <FiatProvider>
                    <FlowProvider>
                      <WalletProvider>
                        <CashProvider>
                          <SwapsProvider>
                            <LimitsProvider>
                              <FeesProvider>
                                <OptionsProvider>
                                  <NudgeProvider>
                                    <AnnouncementProvider>
                                      <ToastProvider>
                                        <ErrorBoundary>
                                          <ConnectProvider>
                                            <App />
                                          </ConnectProvider>
                                        </ErrorBoundary>
                                      </ToastProvider>
                                    </AnnouncementProvider>
                                  </NudgeProvider>
                                </OptionsProvider>
                              </FeesProvider>
                            </LimitsProvider>
                          </SwapsProvider>
                        </CashProvider>
                      </WalletProvider>
                    </FlowProvider>
                  </FiatProvider>
                </NotificationsProvider>
              </AssetsProvider>
            </OperatorProvider>
          </BackupProvider>
        </LanguageProvider>
      </ConfigProvider>
    </NavigationProvider>
    <Analytics />
  </DevModeProvider>,
  // </React.StrictMode>,
)
