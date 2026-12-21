import { useContext, useState } from 'react'
import { createPortal } from 'react-dom'
import { WalletContext } from '../providers/wallet'
import Button from './Button'
import Text from './Text'

export default function BootError() {
  const { svcWallet, loadError, reloadWallet, dismissLoadError } = useContext(WalletContext)
  const [retrying, setRetrying] = useState(false)

  const handleRetry = async () => {
    if (!svcWallet) return window.location.reload()
    setRetrying(true)
    try {
      await reloadWallet()
    } finally {
      setRetrying(false)
    }
  }

  return createPortal(
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'var(--background-color, #fff)',
        zIndex: 9,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '1rem',
          maxWidth: '18rem',
          width: '100%',
          padding: '0 1rem',
        }}
      >
        <Text centered wrap heading>
          {loadError}
        </Text>
        <Button onClick={handleRetry} loading={retrying}>
          {svcWallet ? 'Retry' : 'Reload'}
        </Button>
        {svcWallet ? (
          <Button clear onClick={dismissLoadError}>
            Continue anyway
          </Button>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}
