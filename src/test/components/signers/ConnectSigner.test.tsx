import { pbkdf2Sync } from 'node:crypto'
import type { NetworkName } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { HDKey } from '@scure/bip32'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ConnectSigner from '../../../components/signers/ConnectSigner'
import { handleNativeBack } from '../../../lib/nativeBack'
import { SignerError, type SignerDriver, type SignerLink, type SignerTransport } from '../../../lib/signers/types'
import { fakeDriver, fakeLink, fakeRecord, type FakeLink } from './fakeLink'

const world = vi.hoisted(() => ({ drivers: [] as unknown[], createLink: vi.fn(), prove: vi.fn() }))
vi.mock('../../../lib/signers/drivers', () => ({ signerDrivers: world.drivers }))
vi.mock('../../../lib/signers/link', () => ({ createSignerLink: world.createLink }))
vi.mock('../../../lib/signers/pair', () => ({ proveSigner: world.prove }))

const pin = '246810'
const code = '0123456789abcdef'
const ownWords = 'legal winner thank year wave sausage worth useful legal winner thank yellow'

let links: FakeLink[]
const onClose = vi.fn()
const onConnected = vi.fn()
const forever = () => new Promise<never>(() => {})

const offer = (...drivers: SignerDriver[]) => world.drivers.splice(0, world.drivers.length, ...drivers)
const transport = (changes: Partial<SignerTransport> = {}): SignerTransport => ({
  id: 'nfc',
  approval: 'job',
  enabled: true,
  ...changes,
})
const start = (network: NetworkName = 'regtest') => {
  const user = userEvent.setup({ delay: null })
  const view = render(<ConnectSigner network={network} onClose={onClose} onConnected={onConnected} />)
  return { user, ...view }
}
type User = ReturnType<typeof userEvent.setup>

const page = async (name: string) => {
  const heading = await screen.findByRole('heading', { name })
  // The PIN has the focus on its page, on every other one the title.
  if (name !== 'Choose a PIN for the card') await waitFor(() => expect(heading).toHaveFocus())
  return heading
}
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const field = (name: RegExp) => screen.getByLabelText<HTMLInputElement>(name)
const wordsOnScreen = () => {
  const items = within(screen.getByRole('list', { name: 'Recovery words' })).getAllByRole('listitem')
  return items.map((item, index) => {
    expect(item).toHaveTextContent(new RegExp(`^${index + 1}[a-z]+$`))
    return item.textContent!.replace(/^\d+/, '')
  })
}

const ask = (changes: { wrong: boolean; triesLeft?: number }) => {
  const rule = { min: 4, max: 16, digits: false }
  act(() => links[0].publish({ prompt: { title: 'T', kind: 'pin', rule, submit() {}, ...changes } }))
}

/** Everything that a person or a script could still read on the page. */
const readable = () =>
  [document.body.innerHTML, ...[...document.querySelectorAll('input')].map((input) => input.value)].join(' ')

const toNewWords = async (user: User) => {
  await user.click(await screen.findByRole('button', { name: /^Set up a new card/ }))
  await user.click(button(/^Make new words/))
  await page('Write down these words')
  return wordsOnScreen()
}
const toPin = async (user: User) => {
  const words = await toNewWords(user)
  expect(button('Continue')).toBeDisabled()
  await user.click(screen.getByText('I wrote down all the words in this order.'))
  await user.click(button('Continue'))
  await page('Choose a PIN for the card')
  return words
}
const fillPin = async (user: User, first = pin, second = first) => {
  await user.type(field(/^New PIN/), first)
  await user.type(field(/^Repeat the PIN/), second)
}
const toCode = async (user: User) => {
  const words = await toPin(user)
  await fillPin(user)
  await user.click(button('Continue'))
  await page('Write down the PIN recovery code')
  await user.click(screen.getByText('I wrote down the code.'))
  return words
}

beforeEach(() => {
  links = []
  offer(fakeDriver())
  onClose.mockReset()
  onConnected.mockReset().mockImplementation(forever)
  world.createLink.mockReset().mockImplementation(({ driver }: { driver: SignerDriver }) => {
    const link = fakeLink(driver)
    vi.spyOn(link, 'run')
    links.push(link)
    return link
  })
  world.prove.mockReset().mockImplementation(async (link: SignerLink) => {
    await link.connect()
    return fakeRecord
  })
})

describe('the choice of a hardware wallet', () => {
  const card = fakeDriver({ label: 'Card' })

  it('is skipped when there is only one', async () => {
    start()
    expect(await page('Connect Test card')).toBeInTheDocument()
    expect(world.createLink).toHaveBeenCalledExactlyOnceWith({ driver: world.drivers[0], network: 'regtest' })
  })

  it('has only what this network and this host can use', async () => {
    offer(
      card,
      fakeDriver({
        id: 'two',
        label: 'Reader',
        transports: async () => [transport({ enabled: false }), transport({ id: 'smartcard' })],
      }),
      fakeDriver({ id: 'three', label: 'Mainnet card', networks: ['bitcoin'] }),
      fakeDriver({ id: 'four', label: 'No reader', transports: async () => [] }),
      fakeDriver({ id: 'five', label: 'Broken', transports: () => Promise.reject(new Error('No plugin')) }),
    )
    const { user } = start()
    await screen.findByText('Card')
    expect(screen.getByText('Hold it to your phone.')).toBeInTheDocument()
    expect(screen.getByText('Use it with a card reader.')).toBeInTheDocument()
    for (const name of ['Mainnet card', 'No reader', 'Broken']) expect(screen.queryByText(name)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()

    await user.click(button(/^Reader/))
    await page('Connect Reader')
    await user.click(button('Go back'))
    expect(links[0].calls).toEqual(['close'])
    await user.click(await screen.findByRole('button', { name: /^Card/ }))
    await page('Connect Card')
    expect(links[1].driver).toBe(card)
  })

  it('can be made in the very moment in which it appears', async () => {
    offer(card, fakeDriver({ id: 'two', label: 'Reader' }))
    const eager = new MutationObserver(() => screen.queryByRole('button', { name: /^Reader/ })?.click())
    eager.observe(document.body, { childList: true, subtree: true })
    const { user } = start()
    await page('Connect Reader')
    eager.disconnect()
    await user.click(button('Go back'))
    expect(await screen.findByRole('button', { name: /^Card/ })).toBeInTheDocument()
  })

  it('says what to switch on, and looks again when the app is back in front', async () => {
    let enabled = false
    offer(fakeDriver({ transports: async () => [transport({ enabled })] }))
    start()
    expect(await screen.findByText('Switch on NFC in the settings of your phone.')).toBeInTheDocument()
    expect(button(/^Test card/)).toBeDisabled()

    enabled = true
    act(() => void window.dispatchEvent(new Event('arkade-native-resumed')))
    expect(await screen.findByText('Hold it to your phone.')).toBeInTheDocument()
    expect(button(/^Test card/)).toBeEnabled()
    enabled = false
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(await screen.findByText('Switch on NFC in the settings of your phone.')).toBeInTheDocument()
  })

  it('can be tried again, and ignores an answer that comes too late', async () => {
    const answers: ((found: SignerTransport[]) => void)[] = []
    offer(fakeDriver({ transports: () => new Promise((resolve) => answers.push(resolve)) }))
    const { user } = start()
    await act(async () => answers[0]([]))
    expect(await screen.findByText('This device cannot connect a hardware wallet.')).toBeInTheDocument()
    await user.click(button('Try again'))
    await user.click(button('Try again'))
    await act(async () => answers[2]([transport({ id: 'smartcard' })]))
    await act(async () => answers[1]([transport({ id: 'smartcard', enabled: false })]))
    expect(screen.getByText('Use it with a card reader.')).toBeInTheDocument()
  })
})

describe('a hardware wallet that is already set up', () => {
  const connect = async (user: User) =>
    user.click(await screen.findByRole('button', { name: /^My hardware wallet is already set up/ }))

  it('is checked, and its wallet is restored', async () => {
    const { user, unmount } = start()
    await connect(user)
    expect(await page('Opening your wallet')).toBeInTheDocument()
    expect(links[0].runs).toEqual([{ title: 'Connect Test card', options: { create: undefined } }])
    expect(world.prove).toHaveBeenCalledExactlyOnceWith(links[0], undefined)
    expect(onConnected).toHaveBeenCalledExactlyOnceWith({ link: links[0], record: fakeRecord, restoring: true })
    unmount()
    expect(links[0].calls).toEqual([])
  })

  it('shows what the device needs, and a cancel is no error', async () => {
    const { user } = start()
    await page('Connect Test card')
    links[0].device = forever
    await connect(user)
    expect(await page('Checking your hardware wallet')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Go back' })).toBeNull()

    ask({ wrong: false })
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Enter the PIN of your hardware wallet.')
    await user.type(field(/^Your PIN/), '9999{Enter}')
    ask({ wrong: true, triesLeft: 4 })
    expect(screen.getByRole('alert')).toHaveTextContent('Wrong PIN.4 tries left.')

    await user.click(button('Cancel'))
    expect(await page('Connect Test card')).toBeInTheDocument()
    expect(screen.queryByTestId('error-message')).toBeNull()
    expect(onConnected).not.toHaveBeenCalled()
  })

  it.each([
    ['a blocked card', new SignerError('locked', 'The card is locked.', { triesLeft: 0 }), 'The card is locked.'],
    ['any other error', new Error('Something broke'), 'Something broke'],
  ])('shows %s and can be tried again', async (_, error, text) => {
    const { user } = start()
    await page('Connect Test card')
    links[0].device = () => Promise.reject(error)
    await connect(user)
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(text)

    links[0].device = async () => ({ publicKey: new Uint8Array(33), capabilities: [] })
    await connect(user)
    await waitFor(() => expect(onConnected).toHaveBeenCalledOnce())
  })

  it('has no way to set up a card if the driver cannot do that', async () => {
    offer(fakeDriver({ create: undefined }))
    start()
    await page('Connect Test card')
    expect(screen.queryByRole('button', { name: /^Set up a new card/ })).toBeNull()
  })
})

describe('a new card', () => {
  // Not with the library that the app uses for the seed.
  const seedOf = (words: string) => Uint8Array.from(pbkdf2Sync(words, 'mnemonic', 2048, 64, 'sha512'))
  const keyOf = (words: string, path: string) => hex.encode(HDKey.fromMasterSeed(seedOf(words)).derive(path).publicKey!)
  const created = () => links[0].runs[0].options?.create
  const expectedKey = () => hex.encode(world.prove.mock.calls[0][1])

  it.each<[NetworkName, string]>([
    ['bitcoin', "m/86'/0'/0'/0/0"],
    ['regtest', "m/86'/1'/0'/0/0"],
  ])('gets the words that were on the screen, on %s', async (network, path) => {
    offer(fakeDriver({ networks: [network] }))
    const { user } = start(network)
    const words = (await toCode(user)).join(' ')
    expect(words.split(' ')).toHaveLength(12)
    expect(screen.getByText(/^It unlocks the card after too many wrong PINs/)).toHaveTextContent('16 characters')
    await user.click(button('Set up the card'))

    await page('Opening your wallet')
    expect(links[0].runs).toHaveLength(1)
    expect(links[0].runs[0].title).toBe('Set up the card')
    expect(hex.encode(created()!.seed)).toBe(hex.encode(seedOf(words)))
    expect(created()).toMatchObject({ pin, recoveryCode: code })
    expect(expectedKey()).toBe(keyOf(words, path))
    expect(onConnected).toHaveBeenCalledExactlyOnceWith({ link: links[0], record: fakeRecord, restoring: false })
  })

  it('gets the words that the user has, and their wallet is restored', async () => {
    const { user } = start()
    await user.click(await screen.findByRole('button', { name: /^Set up a new card/ }))
    await user.click(button(/^Use words I have/))
    await page('Enter your recovery words')
    expect(button('Continue')).toBeDisabled()
    expect(screen.queryByRole('button', { name: /scan/i })).toBeNull()

    const enter = async (text: string) => {
      await user.clear(field(/^Recovery words/))
      await user.click(field(/^Recovery words/))
      await user.paste(text)
      expect(screen.queryByText(/^This recovery phrase doesn’t validate/)).toBeNull()
      await user.keyboard('{Enter}')
    }
    await enter('0123456789abcdef'.repeat(4))
    expect(screen.getByText('This is a private key. The card needs recovery words.')).toBeInTheDocument()
    await enter(ownWords.replace('year', 'yearr'))
    expect(screen.getByText('Word 4 isn’t recognized. Check its spelling.')).toBeInTheDocument()
    await enter('legal winner thank')
    expect(screen.getByText(/^Enter the complete recovery phrase/)).toBeInTheDocument()
    await enter(ownWords.replace('yellow', 'year'))
    expect(screen.getByText(/^This recovery phrase doesn’t validate/)).toBeInTheDocument()
    await enter(`  ${ownWords.toUpperCase().replaceAll(' ', '  ')} `)

    await page('Choose a PIN for the card')
    await fillPin(user)
    await user.click(button('Continue'))
    expect(readable()).not.toMatch(/winner/i)
    await user.click(await screen.findByText('I wrote down the code.'))
    await user.click(button('Set up the card'))
    await page('Opening your wallet')
    expect(hex.encode(created()!.seed)).toBe(hex.encode(seedOf(ownWords)))
    expect(expectedKey()).toBe(keyOf(ownWords, "m/86'/1'/0'/0/0"))
    expect(onConnected.mock.calls[0][0].restoring).toBe(true)
  })

  it('blames no word that is still being typed', async () => {
    const { user } = start()
    await user.click(await screen.findByRole('button', { name: /^Set up a new card/ }))
    await user.click(button(/^Use words I have/))
    await page('Enter your recovery words')
    await user.type(field(/^Recovery words/), 'legal')
    expect(screen.getByText('1 word entered')).toBeInTheDocument()
    await user.keyboard(' winnr')
    expect(screen.getByText('2 words entered')).toBeInTheDocument()
    await user.keyboard('{Enter}')
    expect(screen.getByText('Word 2 isn’t recognized. Check its spelling.')).toBeInTheDocument()
    await user.keyboard('{Backspace}')
    expect(screen.getByText('2 words entered')).toBeInTheDocument()
    await user.keyboard(' thank')
    expect(screen.getByText('Word 2 isn’t recognized. Check its spelling.')).toBeInTheDocument()
  })

  it('needs the same PIN twice, by the rule of the driver', async () => {
    const { user } = start()
    await toPin(user)
    await waitFor(() => expect(field(/^New PIN/)).toHaveFocus())
    expect(field(/^New PIN/)).toHaveAccessibleName('New PIN (6 to 16 digits)')
    for (const [first, second, differs] of [
      ['24681', '24681', false],
      ['24681a', '24681a', false],
      ['246810', '24681', false],
      ['246810', '246811', true],
    ] as const) {
      await user.clear(field(/^New PIN/))
      await user.clear(field(/^Repeat the PIN/))
      await fillPin(user, first, `${second}{Enter}`)
      expect(button('Continue')).toBeDisabled()
      expect(screen.queryByText('The two PINs are not the same.') !== null).toBe(differs)
    }
    await user.keyboard('{Backspace}0{Enter}')
    expect(await page('Write down the PIN recovery code')).toBeInTheDocument()
  })

  it('keeps everything while the user goes back and forth', async () => {
    const newRecoveryCode = vi.fn(() => `code-number-${newRecoveryCode.mock.calls.length}`)
    offer(fakeDriver({ create: { ...fakeDriver().create!, newRecoveryCode } }))
    const { user } = start()
    const words = await toCode(user)
    await user.click(button('Go back'))
    expect(field(/^New PIN/)).toHaveValue(pin)
    expect(field(/^Repeat the PIN/)).toHaveValue(pin)
    await user.click(button('Continue'))
    await page('Write down the PIN recovery code')
    expect(document.body).toHaveTextContent('code-number-1')
    expect(screen.getByRole('checkbox')).toBeChecked()
    await user.click(button('Go back'))
    await user.keyboard('{Escape}')
    expect(wordsOnScreen()).toEqual(words)
    expect(screen.getByRole('checkbox')).toBeChecked()
    await user.click(screen.getByText('I wrote down all the words in this order.'))
    expect(button('Continue')).toBeDisabled()
    act(() => void handleNativeBack())
    await page('Choose the recovery words')
    await user.click(button(/^Make new words/))
    expect(wordsOnScreen()).toEqual(words)
    await user.click(button('Go back'))
    await user.click(button('Go back'))
    await page('Connect Test card')
    expect(onClose).not.toHaveBeenCalled()
    const outside = vi.fn()
    window.addEventListener('keydown', outside)
    await user.keyboard('{Escape}')
    window.removeEventListener('keydown', outside)
    expect(onClose).toHaveBeenCalledOnce()
    expect(outside).not.toHaveBeenCalled()
  })

  it('gives another device its own PIN and code, but never other words', async () => {
    const second = { ...fakeDriver().create!, newRecoveryCode: () => 'fedcba9876543210' }
    offer(fakeDriver(), fakeDriver({ id: 'two', label: 'Second card', create: second }))
    const { user } = start()
    await user.click(await screen.findByRole('button', { name: /^Test card/ }))
    const words = await toCode(user)
    for (let step = 0; step < 5; step++) await user.click(button('Go back'))
    await user.click(await screen.findByRole('button', { name: /^Second card/ }))
    expect(await toNewWords(user)).toEqual(words)
    await user.click(button('Continue'))
    expect(field(/^New PIN/)).toHaveValue('')
    await fillPin(user)
    await user.click(button('Continue'))
    await page('Write down the PIN recovery code')
    expect(document.body).toHaveTextContent('fedcba9876543210')
    expect(button('Set up the card')).toBeDisabled()
  })

  it('leaves no secret on the page after its step', async () => {
    const { user } = start()
    const words = await toNewWords(user)
    const shown = () => words.some((word) => readable().includes(`>${word}<`))
    expect(shown()).toBe(true)
    await user.click(screen.getByText('I wrote down all the words in this order.'))
    await user.click(button('Continue'))
    await page('Choose a PIN for the card')
    expect(shown()).toBe(false)
    await fillPin(user)
    expect(readable()).toContain(pin)
    await user.click(button('Continue'))
    await page('Write down the PIN recovery code')
    expect(readable()).not.toContain(pin)
    expect(document.body.textContent).toContain(code)
    await user.click(screen.getByText('I wrote down the code.'))
    // The app comes back to the front, and the list of devices is read again below this step.
    await act(async () => void window.dispatchEvent(new Event('focus')))
    await user.click(button('Set up the card'))
    await page('Opening your wallet')
    expect(document.body.textContent).not.toContain(code)
    expect(shown()).toBe(false)
  })

  it.each([
    ['Escape', () => userEvent.keyboard('{Escape}')],
    ['the Back key', async () => act(() => void handleNativeBack())],
    ['the background', async () => act(() => void window.dispatchEvent(new Event('arkade-native-paused')))],
  ])('stops writing on %s, and the next try has the same words, PIN and code', async (_, cancel) => {
    const { user } = start()
    await toCode(user)
    links[0].device = forever
    await user.click(button('Set up the card'))
    expect(await page('Setting up your card')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Go back' })).toBeNull()

    await cancel()
    expect(await page('Write down the PIN recovery code')).toBeInTheDocument()
    expect(links[0].calls).toEqual(['cancel'])
    expect(screen.queryByTestId('error-message')).toBeNull()
    expect(screen.getByRole('checkbox')).toBeChecked()
    expect(onClose).not.toHaveBeenCalled()

    links[0].device = async () => ({ publicKey: new Uint8Array(33), capabilities: [] })
    await user.click(button('Set up the card'))
    await waitFor(() => expect(onConnected).toHaveBeenCalledOnce())
    expect(links[0].runs[1]).toEqual(links[0].runs[0])
  })

  it('asks for the old PIN if the card has one, and blames nobody for the new one', async () => {
    const { user } = start()
    await toCode(user)
    links[0].device = forever
    for (let attempt = 0; attempt < 2; attempt++) {
      await user.click(button('Set up the card'))
      await page('Setting up your card')
      ask({ wrong: true, triesLeft: 4 })
      expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
        'This card already has a PIN. Enter that PIN, not the new one.',
      )
      expect(screen.getByRole('alert')).toHaveTextContent(/^4 tries left\.$/)
      await user.type(field(/^Your PIN/), 'old pin{Enter}')
      ask({ wrong: true, triesLeft: 3 })
      expect(screen.getByRole('alert')).toHaveTextContent('Wrong PIN.3 tries left.')
      await user.click(button('Cancel'))
      await page('Write down the PIN recovery code')
    }
  })

  it.each([
    ['the card is lost while it is written', 'device'],
    ['the words do not fit the key', 'proof'],
  ])('is not saved if %s', async (_, where) => {
    const { user } = start()
    await toCode(user)
    const error = new SignerError('wrong-signer', 'Nothing was saved.')
    if (where === 'device') links[0].device = () => Promise.reject(error)
    else world.prove.mockRejectedValueOnce(error)
    await user.click(button('Set up the card'))
    expect(await screen.findByText('Nothing was saved.')).toBeInTheDocument()
    expect(await page('Write down the PIN recovery code')).toBeInTheDocument()
    expect(onConnected).not.toHaveBeenCalled()
    expect(vi.mocked(links[0].run).mock.calls[0][2]!.create!.seed).toEqual(new Uint8Array(64))
    for (let step = 0; step < 4; step++) await user.click(button('Go back'))
    await page('Connect Test card')
    expect(screen.queryByText('Nothing was saved.')).toBeNull()
  })

  it('says which PIN and code count when the card had a PIN before, and then opens the wallet', async () => {
    onConnected.mockRejectedValueOnce(new Error('No connection'))
    const { user } = start()
    await toCode(user)
    links[0].device = async () => ({ publicKey: new Uint8Array(33), capabilities: [], keptCode: true })
    await user.click(button('Set up the card'))
    expect(await page('Keep your first PIN recovery code')).toBeInTheDocument()
    expect(screen.getByText(/A newer PIN or code does not work\.$/)).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(onConnected).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    await user.click(button('Continue'))
    expect(await page('The wallet did not open')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('No connection')
    await user.click(button('Try again'))
    expect(await page('Opening your wallet')).toBeInTheDocument()
    expect(onConnected).toHaveBeenCalledTimes(2)
  })

  it('is checked when it is written', async () => {
    world.prove.mockImplementation(forever)
    const { user } = start()
    await toCode(user)
    await user.click(button('Set up the card'))
    expect(await page('Checking your hardware wallet')).toBeInTheDocument()
    expect(onConnected).not.toHaveBeenCalled()
  })

  it('wipes the seed as soon as the card has it', async () => {
    const { user } = start()
    await toCode(user)
    await user.click(button('Set up the card'))
    await page('Opening your wallet')
    expect(vi.mocked(links[0].run).mock.calls[0][2]!.create!.seed).toEqual(new Uint8Array(64))
  })
})

describe('the end of the flow', () => {
  const connect = async (user: User) =>
    user.click(await screen.findByRole('button', { name: /^My hardware wallet is already set up/ }))

  it('shows why the wallet did not open, and tries again without the card', async () => {
    onConnected.mockRejectedValueOnce(new Error('No connection'))
    const { user, unmount } = start()
    await connect(user)
    expect(await page('The wallet did not open')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('No connection')
    await user.click(button('Try again'))
    await page('Opening your wallet')
    await user.keyboard('{Escape}')
    expect(onConnected.mock.calls[1]).toEqual(onConnected.mock.calls[0])
    expect(links[0].runs).toHaveLength(1)
    expect(links[0].calls).toEqual([])
    expect(onClose).not.toHaveBeenCalled()
    unmount()
    expect(links[0].calls).toEqual([])
  })

  it('closes the link if the user gives up after that', async () => {
    onConnected.mockRejectedValueOnce(new Error('No connection'))
    const { user, unmount } = start()
    await connect(user)
    await page('The wallet did not open')
    await user.click(button('Close'))
    expect(onClose).toHaveBeenCalledOnce()
    unmount()
    expect(links[0].calls).toEqual(['close'])
  })

  it('closes the link if the wallet fails to open after the flow is gone', async () => {
    let fail: (error: Error) => void = () => {}
    onConnected.mockImplementation(() => new Promise((_, reject) => (fail = reject)))
    const { user, unmount } = start()
    await connect(user)
    await page('Opening your wallet')
    unmount()
    expect(links[0].calls).toEqual([])
    await act(async () => fail(new Error('No connection')))
    expect(links[0].calls).toEqual(['close'])
  })

  it('never opens a wallet after the flow is gone', async () => {
    let finish: (record: typeof fakeRecord) => void = () => {}
    world.prove.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
    const { user, unmount } = start()
    await connect(user)
    await waitFor(() => expect(world.prove).toHaveBeenCalled())
    unmount()
    expect(links[0].calls).toEqual(['close'])
    await act(async () => finish(fakeRecord))
    expect(onConnected).not.toHaveBeenCalled()
  })
})
