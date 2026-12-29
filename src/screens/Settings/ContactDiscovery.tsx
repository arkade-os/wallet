import { useContext, useEffect, useState } from 'react'
import Button from '../../components/Button'
import { ownedInboxes, type OwnedInbox } from '../../lib/contactOwner'
import type { ContactSession } from '../../lib/contactRequests'
import { ConfigContext } from '../../providers/config'
import { useTranslation } from '../../providers/language'
import { WalletContext } from '../../providers/wallet'

interface Props {
  session: ContactSession
  onChange: (address: string | undefined) => void
}

export function ContactDiscovery({ session, onChange }: Props) {
  const { t } = useTranslation()
  const { svcWallet } = useContext(WalletContext)
  const { config } = useContext(ConfigContext)
  const identity = svcWallet?.identity
  const [owner, setOwner] = useState<{ list: OwnedInbox[]; signal: AbortSignal }>()
  const [selected, setSelected] = useState('')
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    setOwner(undefined)
    setFailed(false)
    setBusy(false)
    setSelected('')
    if (!identity || session.signal.aborted) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, session.signal])
    const clear = () => setOwner(undefined)
    session.signal.addEventListener('abort', clear)
    ownedInboxes(identity, session, signal)
      .then((list) => {
        if (!signal.aborted) setOwner({ list, signal })
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true)
      })
    return () => {
      session.signal.removeEventListener('abort', clear)
      controller.abort()
    }
  }, [identity, session, attempt])

  const list = owner && !owner.signal.aborted ? owner.list : []
  const published = list.find((row) => row.status === 'on') ?? list.find((row) => row.status === 'other')
  const chosen =
    published ??
    list.find((row) => row.address === selected) ??
    list.find((row) => row.address.split('@')[0] === config.lnurlPrimary) ??
    list[0]
  const active = !busy && !failed && published?.status === 'on' ? published.address : undefined
  useEffect(() => onChange(active), [active, onChange])

  async function toggle() {
    if (busy || !chosen || !owner || owner.signal.aborted) return
    setBusy(true)
    try {
      await chosen.toggle()
      if (!owner.signal.aborted) setAttempt((n) => n + 1)
    } catch {
      if (!owner.signal.aborted) setFailed(true)
    }
  }

  if (!chosen && !failed) return null
  return (
    <section className='settings-section'>
      <h2 className='settings-section-label'>{t('requests.discoveryTitle')}</h2>
      {failed ? (
        <>
          <p role='alert' className='contact-request-help'>
            {t('requests.discoveryError')}
          </p>
          <Button secondary label={t('common.tryAgain')} onClick={() => setAttempt((n) => n + 1)} />
        </>
      ) : (
        <>
          {published || list.length === 1 ? (
            <bdi className='wrap-anywhere'>{chosen.address}</bdi>
          ) : (
            <select
              aria-label={t('settings.lightningAddress')}
              className='input'
              value={chosen.address}
              disabled={busy}
              onChange={(event) => setSelected(event.target.value)}
            >
              {list.map(({ address }) => (
                <option key={address}>{address}</option>
              ))}
            </select>
          )}
          <p className='contact-request-help'>
            {t(chosen.status === 'other' ? 'requests.discoveryOther' : 'requests.discoveryInfo')}
          </p>
          <Button
            secondary
            label={t(published ? 'requests.discoveryDisable' : 'requests.discoveryEnable')}
            loading={busy}
            disabled={busy}
            onClick={toggle}
          />
        </>
      )}
    </section>
  )
}
