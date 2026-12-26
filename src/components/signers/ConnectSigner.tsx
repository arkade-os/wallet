import { MnemonicIdentity, type NetworkName } from '@arkade-os/sdk'
import { generateMnemonic, mnemonicToSeed } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { useEffect, useRef, useState } from 'react'
import { useSignerOffers } from '../../hooks/useSignerOffers'
import { isMainnet } from '../../lib/constants'
import { registerNativeBack } from '../../lib/nativeBack'
import { signerErrorText } from '../../lib/signers/errorText'
import { createSignerLink } from '../../lib/signers/link'
import { proveSigner } from '../../lib/signers/pair'
import type { NewSigner, SignerDriver, SignerLink, SignerRecordV1, SignerTransport } from '../../lib/signers/types'
import { useTranslation } from '../../providers/language'
import Button from '../Button'
import LoadingLogo from '../LoadingLogo'
import { Choice, NewCode, NewPin, NewWords, OwnWords, StepPage, type TypedWords } from './ConnectSteps'
import SignerPrompt from './SignerPrompt'

export type ConnectedSigner = {
  link: SignerLink
  record: SignerRecordV1
  /** The key can own coins already, so the wallet has to look for them. */
  restoring: boolean
}

interface ConnectSignerProps {
  network: NetworkName
  onClose: () => void
  /** Opens the wallet. The link is yours from the call on, unless you reject: then the user can try again. */
  onConnected: (signer: ConnectedSigner) => Promise<void>
}

type Step = 'driver' | 'way' | 'words' | 'new-words' | 'own-words' | 'pin' | 'code' | 'old-code' | 'open'
type Busy = 'writing' | 'checking' | 'opening'

/** The secrets of a new card. They are kept nowhere else, and dropped as soon as the card has them. */
type Draft = {
  fresh: string
  wroteWords: boolean
  typed: TypedWords
  /** What goes on the card: the fresh words or the typed ones. */
  words: string
  pin: string
  repeat: string
  code: string
  wroteCode: boolean
}
const nothing: Draft = {
  fresh: '',
  wroteWords: false,
  typed: { value: '', cursor: null },
  words: '',
  pin: '',
  repeat: '',
  code: '',
  wroteCode: false,
}

/** The seed, and the key that the card must have afterwards, come from the very same words. */
async function newCard({ words, pin, code }: Draft, network: NetworkName) {
  const identity = MnemonicIdentity.fromMnemonic(words, { isMainnet: isMainnet(network) })
  const expectedKey = await identity.compressedPublicKey()
  const create: NewSigner = { seed: await mnemonicToSeed(words), pin, recoveryCode: code }
  return { create, expectedKey }
}

/** Connects a hardware wallet, or sets up a new card. The link belongs to this flow until the wallet is open. */
export default function ConnectSigner({ network, onClose, onConnected }: ConnectSignerProps) {
  const { t } = useTranslation()
  const { offers, readOffers } = useSignerOffers(network)
  const [link, setLink] = useState<SignerLink>()
  const [steps, setSteps] = useState<Step[]>([])
  const [draft, setDraft] = useState(nothing)
  const [busy, setBusy] = useState<Busy>()
  const [runs, setRuns] = useState(0)
  const [error, setError] = useState('')
  const [connected, setConnected] = useState<ConnectedSigner>()
  const gone = useRef(false)
  const handedOver = useRef(false)

  const step = steps[steps.length - 1]
  const change = (part: Partial<Draft>) => setDraft((old) => ({ ...old, ...part }))
  const next = (to: Step, part: Partial<Draft> = {}) => {
    change(part)
    setError('')
    setSteps([...steps, to])
  }
  const back = () => {
    if (busy === 'opening' || step === 'old-code') return
    if (busy) return link?.cancel()
    if (steps.length < 2) return onClose()
    if (step === 'way') setLink(undefined)
    setError('')
    setSteps(steps.slice(0, -1))
  }
  const choose = (driver: SignerDriver) => {
    setLink(createSignerLink({ driver, network }))
    // Each driver has its own rules for these two.
    next('way', { pin: '', repeat: '', code: '', wroteCode: false })
  }

  /** After an error or a cancel the same step is back, with everything in it. */
  const attempt = async (kind: Busy, work: () => Promise<void>) => {
    setError('')
    setBusy(kind)
    try {
      await work()
    } catch (err) {
      setBusy(undefined)
      setError(signerErrorText(err))
    }
  }

  const open = (signer: ConnectedSigner) =>
    attempt('opening', async () => {
      setSteps(['open'])
      handedOver.current = true
      try {
        await onConnected(signer)
      } catch (err) {
        handedOver.current = false
        if (gone.current) void signer.link.close()
        throw err
      }
    })

  /** One `run`: open or write the device, then check its key. */
  const pair = async (device: SignerLink, title: string, create?: NewSigner, expectedKey?: Uint8Array) => {
    setRuns((count) => count + 1)
    let keptCode = false
    const action = async () => {
      keptCode = Boolean((await device.connect()).keptCode)
      setBusy('checking')
      return proveSigner(device, expectedKey)
    }
    const record = await device.run(title, action, { create })
    return { record, keptCode }
  }

  const finish = async (signer: ConnectedSigner, keptCode = false) => {
    if (gone.current) return
    setDraft(nothing)
    setConnected(signer)
    if (!keptCode) return open(signer)
    setSteps(['old-code'])
    setBusy(undefined)
  }

  const connectExisting = (device: SignerLink) =>
    attempt('checking', async () => {
      const { record } = await pair(device, t('signer.connectName', { name: device.driver.label }))
      await finish({ link: device, record, restoring: true })
    })

  const setUpCard = (device: SignerLink) =>
    attempt('writing', async () => {
      const { create, expectedKey } = await newCard(draft, network)
      const wipe = () => create.seed.fill(0)
      const { record, keptCode } = await pair(device, t('signer.writeCard'), create, expectedKey).finally(wipe)
      await finish({ link: device, record, restoring: draft.words !== draft.fresh }, keptCode)
    })

  // The choice is skipped only here. Later the list can change below an open step.
  useEffect(() => {
    if (!offers || step) return
    if (offers.length === 1 && offers[0].transport.enabled) choose(offers[0].driver)
    else setSteps(['driver'])
  }, [offers])

  useEffect(() => {
    if (!link) return
    const cancel = () => link.cancel()
    window.addEventListener('arkade-native-paused', cancel)
    return () => {
      window.removeEventListener('arkade-native-paused', cancel)
      if (!handedOver.current) void link.close()
    }
  }, [link])

  const latestBack = useRef(back)
  latestBack.current = back
  useEffect(() => {
    gone.current = false
    const goBack = () => latestBack.current()
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // Otherwise the app leaves the screen.
      event.stopPropagation()
      goBack()
    }
    document.addEventListener('keydown', handleKeyDown)
    const unregister = registerNativeBack(goBack)
    return () => {
      gone.current = true
      document.removeEventListener('keydown', handleKeyDown)
      unregister()
    }
  }, [])

  const hint = ({ id, enabled }: SignerTransport) =>
    id === 'nfc' ? t(enabled ? 'signer.nfcOn' : 'signer.nfcOff') : t(enabled ? 'signer.readerOn' : 'signer.readerOff')

  const busyPage = (kind: Busy) => {
    const [title, text] = {
      writing: [t('signer.settingUp'), t('signer.settingUpText')],
      checking: [t('signer.checking'), t('signer.checkingText')],
      opening: [t('signer.opening'), t('signer.openingText')],
    }[kind]
    return (
      <StepPage key='busy' title={title} text={text}>
        <LoadingLogo />
      </StepPage>
    )
  }

  const driverPage = () => {
    // Nothing to press before the effect above has run: it would undo the choice.
    const rows = step ? offers : undefined
    const none = rows?.length === 0
    const off = none || rows?.some(({ transport }) => !transport.enabled)
    return (
      <StepPage
        key='driver'
        back={back}
        title={t('signer.connect')}
        text={none ? t('signer.noDevice') : t('signer.connectText')}
        buttons={off ? <Button label={t('common.tryAgain')} secondary onClick={readOffers} /> : null}
      >
        {rows?.length ? (
          <div className='settings-row-group'>
            {rows.map(({ driver, transport }) => (
              <Choice
                key={driver.id}
                label={driver.label}
                hint={hint(transport)}
                onClick={transport.enabled ? () => choose(driver) : undefined}
              />
            ))}
          </div>
        ) : null}
      </StepPage>
    )
  }

  const page = () => {
    if (busy) return busyPage(busy)
    if (!link) return driverPage()
    const { create, label } = link.driver
    switch (step) {
      case 'way':
        return (
          <StepPage
            key={step}
            back={back}
            error={error}
            title={t('signer.connectName', { name: label })}
            text={t('signer.connectText')}
          >
            <div className='settings-row-group'>
              <Choice
                label={t('signer.existing')}
                hint={t('signer.existingHint')}
                onClick={() => connectExisting(link)}
              />
              {create ? (
                <Choice label={t('signer.newCard')} hint={t('signer.newCardHint')} onClick={() => next('words')} />
              ) : null}
            </div>
          </StepPage>
        )
      case 'words':
        return (
          <StepPage key={step} back={back} title={t('signer.chooseWords')} text={t('signer.chooseWordsText')}>
            <div className='settings-row-group'>
              <Choice
                label={t('signer.newWords')}
                hint={t('signer.newWordsHint')}
                onClick={() => next('new-words', { fresh: draft.fresh || generateMnemonic(wordlist) })}
              />
              <Choice label={t('signer.ownWords')} hint={t('signer.ownWordsHint')} onClick={() => next('own-words')} />
            </div>
          </StepPage>
        )
      case 'new-words':
        return (
          <NewWords
            key={step}
            back={back}
            words={draft.fresh}
            wrote={draft.wroteWords}
            onChange={(wroteWords) => change({ wroteWords })}
            onDone={() => next('pin', { words: draft.fresh })}
          />
        )
      case 'own-words':
        return (
          <OwnWords
            key={step}
            back={back}
            typed={draft.typed}
            onChange={(typed) => change({ typed })}
            onDone={(words) => next('pin', { words })}
          />
        )
      case 'pin':
        return create ? (
          <NewPin
            key={step}
            back={back}
            pin={draft.pin}
            repeat={draft.repeat}
            rule={create.pin}
            onChange={change}
            onDone={() => next('code', { code: draft.code || create.newRecoveryCode() })}
          />
        ) : null
      case 'code':
        return (
          <NewCode
            key={step}
            back={back}
            code={draft.code}
            error={error}
            wrote={draft.wroteCode}
            onChange={(wroteCode) => change({ wroteCode })}
            onDone={() => setUpCard(link)}
          />
        )
      case 'old-code':
        return connected ? (
          <StepPage
            key={step}
            title={t('signer.oldCode')}
            text={t('signer.oldCodeText')}
            buttons={<Button label={t('common.continue')} onClick={() => open(connected)} />}
          />
        ) : null
      case 'open':
        return connected ? (
          <StepPage
            key={step}
            back={back}
            error={error}
            title={t('signer.notOpened')}
            text={t('signer.notOpenedText')}
            buttons={
              <>
                <Button label={t('common.tryAgain')} onClick={() => open(connected)} />
                <Button label={t('common.close')} secondary onClick={onClose} />
              </>
            }
          />
        ) : null
    }
  }

  return (
    <>
      {page()}
      {link && busy !== 'opening' ? (
        // A new one for each run: a PIN that was typed in the last run is not the one that the card refuses now.
        <SignerPrompt key={runs} link={link} pinText={busy === 'writing' ? t('signer.cardHasPin') : undefined} />
      ) : null}
    </>
  )
}
