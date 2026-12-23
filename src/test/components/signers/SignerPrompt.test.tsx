import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pinFits } from '../../../components/signers/PinInput'
import SignerPrompt from '../../../components/signers/SignerPrompt'
import SheetModal from '../../../components/SheetModal'
import { handleNativeBack } from '../../../lib/nativeBack'
import type { SignerPrompt as Prompt } from '../../../lib/signers/types'
import { fakeLink, type FakeLink } from './fakeLink'

const title = 'Send 2,000 sats'
const submit = vi.fn()
const pinPrompt = (changes: object = {}): Prompt => ({
  title,
  kind: 'pin',
  rule: { min: 4, max: 16, digits: false },
  wrong: false,
  submit,
  ...changes,
})

let link: FakeLink
const show = (prompt?: Prompt) => act(() => link.publish({ prompt }))
const pinField = () => screen.getByLabelText<HTMLInputElement>(/^Your PIN/)
const button = (name: string) => screen.getByRole('button', { name })

beforeEach(() => {
  submit.mockReset()
  link = fakeLink()
})

describe('pinFits', () => {
  it.each([
    ['1234', { min: 4, max: 16, digits: false }, true],
    ['123', { min: 4, max: 16, digits: false }, false],
    ['pässword', { min: 9, max: 9, digits: false }, true],
    ['ääääääääa', { min: 4, max: 16, digits: false }, false],
    ['123456', { min: 6, max: 16, digits: true }, true],
    ['12345a', { min: 6, max: 16, digits: true }, false],
  ])('counts the bytes of %s', (pin, rule, fits) => {
    expect(pinFits(pin, rule)).toBe(fits)
  })
})

describe('SignerPrompt', () => {
  it('shows nothing until the link asks for something', () => {
    render(<SignerPrompt link={link} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    show({ title, kind: 'present', message: 'Hold the card.' })
    expect(screen.getByRole('dialog', { name: title })).toHaveAccessibleDescription('Hold the card.')
  })

  it('sends the PIN once, empties the field, and waits for the next prompt', async () => {
    const user = userEvent.setup()
    render(<SignerPrompt link={link} />)
    show(pinPrompt())
    expect(pinField()).toHaveAccessibleName('Your PIN (4 to 16 characters)')
    expect(pinField()).toHaveAttribute('type', 'password')
    expect(pinField()).toHaveAttribute('autocomplete', 'off')
    expect(pinField()).not.toHaveAttribute('inputmode')

    await user.type(pinField(), '123{Enter}')
    expect(submit).not.toHaveBeenCalled()
    expect(button('Continue')).toBeDisabled()
    await user.type(pinField(), '4{Enter}')
    expect(submit).toHaveBeenCalledExactlyOnceWith('1234')
    expect(pinField()).toHaveValue('')
    expect(pinField()).toBeDisabled()
    expect(button('Continue')).toHaveAttribute('aria-busy', 'true')
    await user.click(button('Continue'))
    expect(submit).toHaveBeenCalledOnce()

    show(pinPrompt({ wrong: true, triesLeft: 4 }))
    expect(screen.getByRole('alert')).toHaveTextContent('Wrong PIN.4 tries left.')
    expect(pinField()).toBeEnabled()
    expect(pinField()).toHaveFocus()
  })

  it('shows a number keyboard for digits, and warns before the last try', () => {
    render(<SignerPrompt link={link} />)
    show(pinPrompt({ rule: { min: 6, max: 8, digits: true }, triesLeft: 1 }))
    expect(pinField()).toHaveAccessibleName('Your PIN (6 to 8 digits)')
    expect(pinField()).toHaveAttribute('inputmode', 'numeric')
    expect(screen.getByRole('alert')).toHaveTextContent(/^Last try\. If this PIN is wrong, the card locks\.$/)
  })

  it('keeps what was typed when something else of the link changes', async () => {
    render(<SignerPrompt link={link} />)
    show(pinPrompt())
    await userEvent.type(pinField(), '12')
    act(() => link.publish({ connected: true }))
    expect(pinField()).toHaveValue('12')
  })

  it.each([
    ['the prompt ends', () => show(undefined)],
    ['the app goes to the background', () => fireEvent(window, new Event('arkade-native-paused'))],
  ])('forgets the typed PIN when %s', async (_, leave) => {
    render(<SignerPrompt link={link} />)
    show(pinPrompt())
    const field = pinField()
    await userEvent.type(field, '1234')
    leave()
    expect(field).toHaveValue('')
    show(pinPrompt())
    expect(pinField()).toHaveValue('')
  })

  it('says progress in quarters, however many signatures there are', () => {
    render(<SignerPrompt link={link} />)
    const heard = new Set<string>()
    for (let done = 0; done <= 22; done++) {
      show({ title, kind: 'signing', message: `Signing ${Math.min(done + 1, 22)} of 22.`, done, total: 22 })
      heard.add(screen.getByRole('status').textContent!)
    }
    expect([...heard]).toEqual([0, 6, 12, 18, 22].map((done) => `${done} of 22 signed`))
    expect(screen.getByText('Signing 22 of 22.')).toBeVisible()
  })

  it.each([
    ['other-signer', 'accept', 'Use this card', /This is another card/],
    ['unlock', 'retry', 'Try again', /Unlock your hardware wallet/],
  ] as const)('answers %s once', async (kind, method, label, text) => {
    const answer = vi.fn()
    render(<SignerPrompt link={link} />)
    show({ title, kind, [method]: answer } as unknown as Prompt)
    expect(screen.getByRole('status')).toHaveTextContent(text)
    await userEvent.click(button(label))
    await userEvent.click(button(label))
    expect(answer).toHaveBeenCalledOnce()
    expect(link.calls).toEqual([])
  })

  it('cancels with the button, Escape and Android Back, and lets nothing else hear them', async () => {
    const app = vi.fn()
    window.addEventListener('keydown', app)
    render(<SignerPrompt link={link} />)
    const prompt: Prompt = { title, kind: 'present', message: 'Hold the card.' }
    for (const leave of [
      () => userEvent.click(button('Cancel')),
      () => userEvent.keyboard('{Escape}'),
      () => fireEvent.keyDown(document.body, { key: 'Escape' }),
      () => act(() => void handleNativeBack()),
    ]) {
      show(prompt)
      link.calls.length = 0
      await leave()
      expect(link.calls).toEqual(['cancel'])
    }
    expect(app).not.toHaveBeenCalled()

    await userEvent.keyboard('{Escape}')
    expect(app).toHaveBeenCalledOnce()
    expect(handleNativeBack()).toBe(false)
    window.removeEventListener('keydown', app)
  })

  it('leaves the sheet below open, and gives the focus back to it', async () => {
    const closeSheet = vi.fn()
    render(
      <>
        <SheetModal isOpen onClose={closeSheet} ariaLabel='Payment'>
          <button type='button'>Pay</button>
        </SheetModal>
        <SignerPrompt link={link} />
      </>,
    )
    const pay = screen.getByRole('button', { name: 'Pay' })
    pay.focus()
    show(pinPrompt())
    await waitFor(() => expect(pinField()).toHaveFocus())
    // As when the focus was lost: the library stops the key only while the focus is in its own sheet.
    fireEvent.keyDown(document.body, { key: 'Escape' })
    await waitFor(() => expect(pay).toHaveFocus())
    expect(closeSheet).not.toHaveBeenCalled()
  })

  it('does not put the focus on Cancel, and does not take it away from there', async () => {
    render(<SignerPrompt link={link} />)
    show({ title, kind: 'present', message: 'Hold the card.' })
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement))
    expect(button('Cancel')).not.toHaveFocus()
    button('Cancel').focus()
    show({ title, kind: 'signing', message: 'Signing 1 of 2.', done: 0, total: 2 })
    expect(button('Cancel')).toHaveFocus()
  })
})
