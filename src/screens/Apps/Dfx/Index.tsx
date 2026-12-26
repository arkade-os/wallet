import { useContext, useEffect, useState } from 'react'
import Padded from '../../../components/Padded'
import Header from '../../../components/Header'
import Content from '../../../components/Content'
import FlexCol from '../../../components/FlexCol'
import LoadingLogo from '../../../components/LoadingLogo'
import Text from '../../../components/Text'
import { WalletContext } from '../../../providers/wallet'
import { getReceivingAddresses } from '../../../lib/operator'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { useTranslation } from '../../../providers/language'
import { isNativeHost } from '../../../lib/nativeBridge'
import Button from '../../../components/Button'
import { signerErrorText } from '../../../lib/signers/errorText'
import { signerErrorOf } from '../../../lib/signers/types'

export default function AppDfx() {
  const { svcWallet, wallet, signerLink } = useContext(WalletContext)
  const signer = wallet?.signer
  const supported = !signer || signer.capabilities.includes('ecdsa')
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()

  const [dfxUrl, setDfxUrl] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const login = t('signer.dfxLogin')

  const authenticate = async () => {
    if (!svcWallet || !supported || busy) return
    setBusy(true)
    setError('')
    const sign = async () => {
      const { offchainAddr } = await getReceivingAddresses(svcWallet)

      const message = `By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_the_provided_Blockchain_address._Your_ID:_${offchainAddr}`
      const messageHash = sha256(new TextEncoder().encode(message))
      const signatureBytes = await svcWallet.identity.signMessage(messageHash, 'ecdsa')
      const signature = bytesToHex(signatureBytes)

      return (
        `https://app.dfx.swiss/buy/?address=${encodeURIComponent(offchainAddr)}` +
        `&signature=${encodeURIComponent(signature)}&wallet=Arkade&headless=true`
      )
    }
    try {
      if (signer && !signerLink) return setError(t('signer.errorAbsent'))
      setDfxUrl(await (signerLink ? signerLink.run(login, sign) : sign()))
    } catch (cause) {
      setError(signerErrorOf(cause) ? signerErrorText(cause) : t('apps.dfxConnectionFailed'))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!signer && !signerLink) void authenticate()
  }, [svcWallet, signer, signerLink])

  if (!dfxUrl && !error && !signer && !signerLink) return <LoadingLogo text={t('loading.connectingToDfx')} />

  return (
    <>
      <Header text={t('apps.dfx')} back={() => navigate(Pages.Wallet)} />
      <Content>
        <Padded>
          <FlexCol gap='2rem' between>
            {!dfxUrl ? (
              <>
                {error || !supported ? (
                  <Text color='neutral-800' small thin wrap centered>
                    {error || t('signer.errorUnsupported')}
                  </Text>
                ) : null}
                {supported && (signer || signerLink) ? (
                  <Button label={login} onClick={authenticate} loading={busy} disabled={busy || !svcWallet} />
                ) : null}
              </>
            ) : isNativeHost() ? (
              <>
                <Text wrap>{t('native.dfxContinue')}</Text>
                <Button
                  label={t('native.dfxOpen')}
                  onClick={() => window.open(dfxUrl!, '_blank', 'noopener,noreferrer')}
                />
              </>
            ) : (
              <iframe
                src={dfxUrl!}
                title={t('apps.dfx')}
                style={{ height: '100%' }}
                allow='clipboard-write; clipboard-read'
                referrerPolicy='strict-origin-when-cross-origin'
                sandbox='allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals'
              />
            )}
          </FlexCol>
        </Padded>
      </Content>
    </>
  )
}
