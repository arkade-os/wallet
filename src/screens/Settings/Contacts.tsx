import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { BackupContext } from '../../providers/backup'
import './Contacts.css'
import ArrowIcon from '../../icons/Arrow'
import BackIcon from '../../icons/Back'
import Button from '../../components/Button'
import Checkbox from '../../components/Checkbox'
import Content from '../../components/Content'
import ErrorMessage from '../../components/Error'
import Header from './Header'
import InputContainer from '../../components/InputContainer'
import Padded from '../../components/Padded'
import SheetModal from '../../components/SheetModal'
import TransactionsList from '../../components/TransactionsList'
import UsersRound from '../../icons/UsersRound'
import {
  CONTACTS_KEY,
  GRANT_PREFIX,
  REQUEST_KEY_PREFIX,
  contactAddressForActivity,
  contactDisplayName,
  forgetContact,
  isReusableContact,
  readContacts,
  readRecents,
  saveContact,
  type Contact,
} from '../../lib/contacts'
import { consoleError } from '../../lib/logs'
import { emptySendInfo, FlowContext } from '../../providers/flow'
import { NavigationContext, Pages } from '../../providers/navigation'
import { useTranslation } from '../../providers/language'
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard'
import { WalletContext } from '../../providers/wallet'
import { blockedPrefix, codePrefix, parseContactCode, type ContactSession } from '../../lib/contactRequests'
import { contactAddress } from '../../lib/contactDiscovery'
import { ContactInbox, LinkInbox, RequestMoney, useRequestIdentity } from './ContactRequests'
import { ContactDiscovery } from './ContactDiscovery'

type EditorMode = 'new' | 'edit' | 'convert'

const initialFor = (label: string): string => label.trim().charAt(0).toUpperCase() || '?'

export default function Contacts() {
  const { backupContacts } = useContext(BackupContext)
  const { navigate } = useContext(NavigationContext)
  const { setSendInfo } = useContext(FlowContext)
  const { txs } = useContext(WalletContext)
  const identity = useRequestIdentity()
  const session = identity?.session
  const [published, setPublished] = useState<{ session: ContactSession; address: string }>()
  const ownHandle = session && published?.session === session ? published.address : undefined
  const publish = useCallback(
    (address?: string) => {
      setPublished(session && address ? { session, address } : undefined)
    },
    [session],
  )
  const { t } = useTranslation()
  const copyAddress = useCopyToClipboard()
  const [contacts, setContacts] = useState(readContacts)
  const [recents, setRecents] = useState(readRecents)
  const [selected, setSelected] = useState<string>()
  const [editing, setEditing] = useState(false)
  const [mode, setMode] = useState<EditorMode>('new')
  const [address, setAddress] = useState('')
  const [name, setName] = useState('')
  const [editContact, setEditContact] = useState<Contact>()
  const editTarget = editContact?.address
  const [unlink, setUnlink] = useState(false)
  const [error, setError] = useState('')
  const [deleting, setDeleting] = useState(false)
  const contact = contacts.find(({ address }) => address === selected)
  const editorVersion = useRef(0)

  useLayoutEffect(() => {
    editorVersion.current++
  }, [selected, editing, address, name, unlink])

  const refresh = () => {
    setContacts(readContacts())
    setRecents(readRecents())
  }

  useEffect(() => {
    const onStorage = ({ key }: StorageEvent) => {
      if (
        key === null ||
        key === CONTACTS_KEY ||
        key.startsWith(REQUEST_KEY_PREFIX) ||
        key.startsWith(GRANT_PREFIX) ||
        key.startsWith(blockedPrefix)
      )
        refresh()
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const closeEditor = () => {
    setEditing(false)
    setAddress('')
    setName('')
    setEditContact(undefined)
    setError('')
  }

  const openNew = (preset?: string) => {
    setMode(preset ? 'convert' : 'new')
    setAddress(preset ?? '')
    setName('')
    setEditContact(undefined)
    setError('')
    setEditing(true)
  }

  const openEdit = (target: string) => {
    const item = contacts.find((contact) => contact.address === target)
    if (!item) return
    setMode('edit')
    setUnlink(false)
    setAddress(item.address)
    setName(item.name ?? '')
    setEditContact(item)
    setError('')
    setEditing(true)
  }

  const select = (address: string) => {
    const item = contacts.find((contact) => contact.address === address)
    if (!item) return
    setSelected(item.address)
    setDeleting(false)
    setError('')
  }

  const contactsChanged = () => {
    backupContacts(readContacts()).catch((err) => consoleError(err, 'failed to backup contacts'))
    refresh()
  }
  const finishChange = async (change: Promise<boolean>, target?: string) => {
    const version = ++editorVersion.current
    const saved = await change
    if (saved) contactsChanged()
    if (version !== editorVersion.current) return
    if (!saved) {
      const latest = readContacts()
      setContacts(latest)
      const current = latest.find((c) => c.address === editTarget)
      if (editContact && (!current || current.requestGrant !== editContact.requestGrant))
        return setError(t('contacts.permissionChanged'))
      return setError(t('contacts.saveFailed'))
    }
    setSelected(target)
    setDeleting(false)
    closeEditor()
  }

  const save = () => {
    setError('')
    const input = address.trim()
    const code = identity && parseContactCode(input, identity.own, identity.session.network)
    if (
      input.startsWith(codePrefix) &&
      (!code ||
        (editTarget && code.address !== editTarget) ||
        contacts.some(
          (c) =>
            c.requestKey &&
            ((c.address === code.address && c.requestKey !== code.key) ||
              (c.requestKey === code.key && c.address !== code.address)),
        ))
    )
      return setError(t('requests.invalidCode'))
    const target = code?.address ?? input
    if (!isReusableContact(target)) return setError(t('contacts.invalidAddress'))
    if (contacts.some((contact) => contact.address === target && contact.address !== editTarget)) {
      return setError(t('contacts.addressTaken'))
    }
    const requestKey = mode === 'edit' && unlink && target === editTarget && !code ? null : code?.key
    const reviewedGrant = editContact ? (editContact.requestGrant ?? null) : undefined
    return finishChange(saveContact(target, name, editTarget, requestKey, reviewedGrant), target)
  }

  const remove = () => {
    if (selected) return finishChange(forgetContact(selected))
  }

  const send = () => {
    if (!contact) return
    setSendInfo({ ...emptySendInfo, recipient: contact.address })
    navigate(Pages.SendForm)
  }

  // Only this payee's own rows, matched on the same destination the recorder used.
  const history = contact ? txs.filter((tx) => contactAddressForActivity(tx) === contact.address) : []
  const countLabel = contacts.length === 1 ? t('contacts.countOne') : t('contacts.count', { count: contacts.length })
  const sendCountLabel = (count: number) =>
    count === 1 ? t('contacts.sentTimesOne') : t('contacts.sentTimes', { count })
  const editorTitle =
    mode === 'edit' ? t('contacts.edit') : mode === 'convert' ? t('contacts.convert') : t('contacts.addNew')

  return (
    <>
      <Header text={t('contacts.title')} back />
      <Content>
        <Padded>
          <div className='settings-page contact-page'>
            {identity ? (
              <div hidden={Boolean(contact && (ownHandle || !contactAddress(contact.address)))}>
                <ContactDiscovery session={identity.session} onChange={publish} />
              </div>
            ) : null}
            {contact ? (
              <>
                <section className='contact-detail'>
                  <div className='contact-detail-head'>
                    <button
                      type='button'
                      className='contact-detail-back'
                      aria-label={t('contacts.title')}
                      onClick={() => setSelected(undefined)}
                    >
                      <BackIcon />
                    </button>
                    <span className='settings-section-label'>{t('contacts.saved')}</span>
                  </div>
                  <div className='contact-identity'>
                    <span className='contact-avatar' aria-hidden='true'>
                      {initialFor(contactDisplayName(contact))}
                    </span>
                    <div className='contact-identity-copy'>
                      <h2>{contactDisplayName(contact)}</h2>
                      <button
                        type='button'
                        className='contact-destination'
                        title={t('components.copyAddress')}
                        onClick={() => copyAddress(contact.address)}
                      >
                        {contact.address}
                      </button>
                      <div className='contact-stats'>
                        <span>{sendCountLabel(contact.sendCount)}</span>
                        {contact.lastSentAt ? (
                          <span>
                            {t('contacts.lastSent', {
                              date: new Date(contact.lastSentAt).toLocaleDateString(),
                            })}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                  <Button label={t('contacts.sendToName', { name: contactDisplayName(contact) })} onClick={send} />
                  {identity && contactAddress(contact.address) ? (
                    ownHandle ? (
                      contact.requestKey ? (
                        <RequestMoney
                          key={contact.requestGrant}
                          identity={{ session: identity.session, own: { ...identity.own, address: ownHandle } }}
                          contact={contact}
                        />
                      ) : (
                        <LinkInbox
                          key={contact.address}
                          session={identity.session}
                          own={ownHandle}
                          target={contact}
                          onLinked={contactsChanged}
                        />
                      )
                    ) : (
                      <p className='contact-request-help'>{t('requests.enableFirst')}</p>
                    )
                  ) : identity ? (
                    <RequestMoney key={contact.requestGrant ?? contact.address} identity={identity} contact={contact} />
                  ) : null}
                  <div className='contact-detail-actions'>
                    <Button label={t('contacts.edit')} secondary onClick={() => openEdit(contact.address)} />
                    <Button
                      label={deleting ? t('contacts.confirmDelete') : t('contacts.delete')}
                      secondary
                      onClick={() => (deleting ? remove() : setDeleting(true))}
                    />
                  </div>
                  <ErrorMessage error={Boolean(error)} text={error} />
                </section>
                <section className='settings-section contact-history'>
                  <p className='settings-section-label'>{t('contacts.history')}</p>
                  {history.length ? (
                    <TransactionsList mode='static' addressFilter={contact.address} />
                  ) : (
                    <p className='contact-history-empty'>{t('contacts.historyEmpty')}</p>
                  )}
                </section>
              </>
            ) : (
              <>
                {identity ? (
                  <ContactInbox
                    key={identity.own.key + identity.own.address}
                    identity={identity}
                    contacts={contacts}
                    handle={ownHandle}
                    onLinked={contactsChanged}
                  />
                ) : null}
                <section className='settings-section'>
                  <div className='contact-section-head'>
                    <p className='settings-section-label'>{t('contacts.saved')}</p>
                    <span className='contact-count'>{countLabel}</span>
                  </div>
                  <Button label={t('contacts.addNew')} secondary onClick={() => openNew()} />
                  {contacts.length ? (
                    <div className='contact-list settings-row-group'>
                      {contacts.map((item) => (
                        <button
                          key={item.address}
                          type='button'
                          className='settings-row contact-list-item'
                          aria-label={contactDisplayName(item)}
                          onClick={() => select(item.address)}
                        >
                          <span className='settings-row__main'>
                            <span className='contact-avatar contact-avatar--row' aria-hidden='true'>
                              {initialFor(contactDisplayName(item))}
                            </span>
                            <span className='contact-list-item-copy'>
                              <strong>{contactDisplayName(item)}</strong>
                              <small>{item.name?.trim() ? item.address : sendCountLabel(item.sendCount)}</small>
                            </span>
                          </span>
                          <span className='settings-row__chevron' aria-hidden='true'>
                            <ArrowIcon />
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className='contact-empty'>
                      <UsersRound size={24} />
                      <h2>{t('contacts.empty')}</h2>
                      <p>{t('contacts.emptyHint')}</p>
                    </div>
                  )}
                </section>
                <section className='settings-section'>
                  <p className='settings-section-label'>{t('contacts.recents')}</p>
                  {recents.length ? (
                    <div className='contact-list settings-row-group'>
                      {recents.map((item) => {
                        const saved = contacts.find((contact) => contact.address === item.address)
                        return (
                          <button
                            key={item.address}
                            type='button'
                            className='settings-row contact-list-item contact-recent'
                            aria-label={saved ? t('contacts.open') : t('contacts.convert')}
                            onClick={() => (saved ? select(item.address) : openNew(item.address))}
                          >
                            <span className='settings-row__main'>
                              <span className='contact-avatar contact-avatar--row' aria-hidden='true'>
                                {initialFor(saved ? contactDisplayName(saved) : item.address)}
                              </span>
                              <span className='contact-list-item-copy'>
                                <strong>{saved ? contactDisplayName(saved) : item.address}</strong>
                                <small>{saved?.name?.trim() ? item.address : sendCountLabel(item.sendCount)}</small>
                              </span>
                            </span>
                            <span className='contact-recent-action'>
                              {saved ? t('contacts.open') : t('contacts.convert')}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  ) : (
                    <p className='contact-history-empty'>{t('contacts.recentsEmpty')}</p>
                  )}
                </section>
              </>
            )}
          </div>
        </Padded>
      </Content>
      <SheetModal isOpen={editing} onClose={closeEditor}>
        <div className='contact-form'>
          <p className='settings-section-label'>{editorTitle}</p>
          <ErrorMessage error={Boolean(error)} text={error} />
          <InputContainer label={t('contacts.name')}>
            <input
              data-testid='contact-name'
              id='contact-name'
              className='input'
              aria-label={t('contacts.name')}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </InputContainer>
          <InputContainer label={t('common.address')}>
            <textarea
              data-testid='contact-address'
              id='contact-address'
              className='input contact-address-input'
              aria-label={t('common.address')}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              rows={3}
            />
          </InputContainer>
          {editContact?.requestKey && address.trim() === editTarget ? (
            <Checkbox text={t('requests.allow')} checked={!unlink} onChange={() => setUnlink(!unlink)} />
          ) : identity ? (
            <p className='contact-request-help'>
              {address.trim().startsWith(codePrefix) ? t('requests.verify') : t('requests.paste')}
            </p>
          ) : null}
          <Button label={t('contacts.save')} onClick={save} />
          <Button label={t('common.cancel')} secondary onClick={closeEditor} />
        </div>
      </SheetModal>
    </>
  )
}
