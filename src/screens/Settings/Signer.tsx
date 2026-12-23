import { useState, useSyncExternalStore } from 'react'
import { hex } from '@scure/base'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import ErrorMessage from '../../components/Error'
import FlexCol from '../../components/FlexCol'
import Padded from '../../components/Padded'
import Table from '../../components/Table'
import Text from '../../components/Text'
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard'
import CopyIcon from '../../icons/Copy'
import { GreenStatusIcon } from '../../icons/Status'
import { signerErrorText } from '../../lib/signers/errorText'
import { proveSigner } from '../../lib/signers/pair'
import type { SignerLink, SignerRecordV1 } from '../../lib/signers/types'
import { useTranslation } from '../../providers/language'
import Header from './Header'

interface SignerProps {
  link: SignerLink
  record: SignerRecordV1
}

export default function Signer({ link, record }: SignerProps) {
  const { t } = useTranslation()
  const copyToClipboard = useCopyToClipboard()
  const { connected, transport } = useSyncExternalStore(link.subscribe, link.getSnapshot)
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState(false)
  const [error, setError] = useState('')

  const { driver } = link
  // A card that is held to a phone is gone after each signature.
  const heldOnly = transport?.approval === 'job'
  const connection = connected ? t('signer.connected') : t(heldOnly ? 'signer.whileSigning' : 'signer.notConnected')
  const abilities = {
    tapscript: t('signer.canPay'),
    'ownership-proof': t('signer.canProve'),
    ecdsa: t('signer.canLogin'),
  }

  const check = async () => {
    setChecked(false)
    setError('')
    setChecking(true)
    try {
      await link.run(t('signer.check'), () => proveSigner(link, hex.decode(record.publicKey)))
      setChecked(true)
    } catch (err) {
      setError(signerErrorText(err))
    }
    setChecking(false)
  }

  return (
    <>
      <Header text={t('signer.hardwareWallet')} back />
      <Content>
        <Padded>
          <FlexCol gap='1.5rem' className='settings-page'>
            <Table
              variant='receipt'
              data={[
                [t('signer.name'), driver.label],
                [t('signer.connection'), connection],
              ]}
            />
            <section className='settings-section'>
              <h2 className='settings-section-label'>{t('signer.canSign')}</h2>
              <ul className='flex flex-col gap-2'>
                {record.capabilities.map((capability) => (
                  <li key={capability} className='flex items-center gap-2 [&>svg]:shrink-0'>
                    <GreenStatusIcon small />
                    {abilities[capability]}
                  </li>
                ))}
              </ul>
            </section>
            {driver.signs === 'digest' ? (
              <section className='settings-section'>
                <h2 className='settings-section-label'>{t('signer.beforeSigning')}</h2>
                <Text wrap>{t('signer.checkAmount')}</Text>
              </section>
            ) : null}
            <section className='settings-section'>
              <h2 className='settings-section-label'>{t('signer.lost')}</h2>
              <Text wrap>{t('signer.lostText')}</Text>
            </section>
            <section className='settings-section'>
              <h2 className='settings-section-label'>{t('signer.key')}</h2>
              <button
                type='button'
                aria-label={`${t('common.copy')} ${record.publicKey}`}
                className='flex items-center gap-3 text-left text-sm'
                onClick={() => copyToClipboard(record.publicKey)}
              >
                <span className='break-all'>{record.publicKey}</span>
                <span aria-hidden className='shrink-0'>
                  <CopyIcon small />
                </span>
              </button>
            </section>
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <div role='alert'>
          <ErrorMessage error={Boolean(error)} text={error} />
        </div>
        <div role='status'>
          {checked ? (
            <p className='flex items-center justify-center gap-2 [&>svg]:shrink-0'>
              <GreenStatusIcon small />
              {t('signer.checked')}
            </p>
          ) : null}
        </div>
        <Button label={t('signer.check')} loading={checking} onClick={check} />
        {connected ? <Button label={t('signer.disconnect')} secondary onClick={() => void link.close()} /> : null}
      </ButtonsOnBottom>
    </>
  )
}
