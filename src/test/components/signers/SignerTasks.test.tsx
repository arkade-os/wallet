import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SignerTasks from '../../../components/signers/SignerTasks'
import { LanguageContext, translate } from '../../../providers/language'
import { SignerError, type SignerTask } from '../../../lib/signers/types'
import { Language } from '../../../lib/types'
import { fakeLink, type FakeLink } from './fakeLink'

const task = (kind: SignerTask['kind'], changes: Partial<SignerTask> = {}): SignerTask => ({
  kind,
  swaps: false,
  run: vi.fn(async () => {}),
  ...changes,
})

let link: FakeLink
const onFinished = vi.fn()
const show = (...tasks: SignerTask[]) => render(<SignerTasks link={link} tasks={tasks} onFinished={onFinished} />)
const row = (title: string) => within(screen.getByRole('heading', { name: title }).closest('li')!)

beforeEach(() => {
  link = fakeLink()
  onFinished.mockReset()
})

describe('SignerTasks', () => {
  it('shows nothing without work', () => {
    const { container } = show()
    expect(container).toBeEmptyDOMElement()
  })

  it('names every kind of work, and says that payments wait', () => {
    show(task('interrupted-send'), task('swaps'), task('recover-coins'), task('expired-deposit'), task('operator-key'))
    const section = screen.getByRole('region', { name: 'Waiting for your hardware wallet' })
    expect(
      within(section)
        .getAllByRole('heading', { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual([
      'Finish an interrupted payment',
      'Finish your swaps',
      'Get back expired coins',
      'Renew a Bitcoin deposit',
      'Move coins to the new operator key',
    ])
    expect(row('Finish an interrupted payment').getByText(/Other payments wait until it is done/)).toBeInTheDocument()
    expect(within(section).getAllByRole('button')).toHaveLength(5)
  })

  it('shows a deadline in the language of the user, and only a large number of signatures', () => {
    const t = (key: string, params?: Record<string, string | number>) => translate(Language.Portuguese, key, params)
    const tasks = [
      task('swaps', { deadline: 1_798_000_000, signatures: 24 }),
      task('recover-coins', { signatures: 10 }),
    ]
    render(
      <LanguageContext.Provider value={{ language: Language.Portuguese, t }}>
        <SignerTasks link={link} tasks={tasks} onFinished={onFinished} />
      </LanguageContext.Provider>,
    )
    expect(row('Termine suas trocas').getByText(/^Faça isto antes de .*dez.* 2026/)).toBeInTheDocument()
    expect(row('Termine suas trocas').getByText('Precisa de 24 assinaturas.')).toBeInTheDocument()
    expect(screen.getAllByText(/^Faça isto antes|assinaturas\.$/)).toHaveLength(2)
  })

  it('runs one task at a time, with the permit that it needs', async () => {
    let finish = () => {}
    const swaps = task('swaps', { swaps: true, run: vi.fn(() => new Promise<void>((resolve) => (finish = resolve))) })
    const coins = task('recover-coins')
    const user = userEvent.setup()
    show(swaps, coins)
    await user.click(screen.getByRole('button', { name: 'Sign now: Finish your swaps' }))
    expect(link.runs).toEqual([{ title: 'Finish your swaps', options: { swaps: true } }])
    expect(row('Finish your swaps').getByRole('button')).toHaveAttribute('aria-busy', 'true')
    expect(row('Get back expired coins').getByRole('button')).toBeDisabled()
    expect(onFinished).not.toHaveBeenCalled()

    finish()
    await waitFor(() => expect(onFinished).toHaveBeenCalledOnce())
    await user.click(screen.getByRole('button', { name: 'Sign now: Get back expired coins' }))
    expect(coins.run).toHaveBeenCalledOnce()
    expect(link.runs[1].options).toEqual({ swaps: false })
  })

  it('shows an error at its task until the next try, and reads the tasks again', async () => {
    const run = vi.fn(async () => {})
    run.mockRejectedValueOnce(new Error('wrapped', { cause: new SignerError('absent', 'The card is gone.') }))
    run.mockRejectedValueOnce(new Error('No connection'))
    const user = userEvent.setup()
    show(task('swaps', { run }), task('recover-coins'))
    const swaps = row('Finish your swaps')
    await user.click(swaps.getByRole('button'))
    expect(await swaps.findByRole('alert')).toHaveTextContent('The card is gone.')
    expect(row('Get back expired coins').getByRole('alert')).toBeEmptyDOMElement()
    expect(onFinished).toHaveBeenCalledTimes(1)
    await user.click(swaps.getByRole('button'))
    await waitFor(() => expect(swaps.getByRole('alert')).toHaveTextContent('No connection'))
    await user.click(swaps.getByRole('button'))
    await waitFor(() => expect(swaps.getByRole('alert')).toBeEmptyDOMElement())
    expect(onFinished).toHaveBeenCalledTimes(3)
  })

  it.each(['cancelled', 'refused'] as const)('shows no error when it was %s', async (kind) => {
    const user = userEvent.setup()
    show(task('swaps', { run: () => Promise.reject(new SignerError(kind)) }))
    await user.click(screen.getByRole('button'))
    await waitFor(() => expect(onFinished).toHaveBeenCalledOnce())
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(screen.getByRole('button')).toBeEnabled()
  })
})
