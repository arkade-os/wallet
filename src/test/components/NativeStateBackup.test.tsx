import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({ native: true, exportState: vi.fn(), importState: vi.fn(), pending: vi.fn() }))
vi.mock('../../lib/nativeBridge', () => ({ isNativeHost: () => mocks.native }))
vi.mock('../../lib/nativeStateBackup', () => ({
  exportNativeStateBackup: mocks.exportState,
  hasPendingNativeStateRestore: mocks.pending,
  importNativeStateBackup: mocks.importState,
}))

import NativeStateBackup from '../../components/NativeStateBackup'

const saved = 'Encrypted wallet backup saved. Keep its password somewhere safe.'

beforeEach(() => {
  mocks.native = true
  mocks.exportState.mockReset().mockResolvedValue(undefined)
  mocks.importState.mockReset().mockResolvedValue(undefined)
  mocks.pending.mockReset().mockReturnValue(false)
})

const backgroundCases = (['export', 'import'] as const).flatMap((mode) =>
  (['native pause', 'hidden document'] as const).map((event) => ({ mode, event })),
)

function background(event: (typeof backgroundCases)[number]['event']) {
  if (event === 'native pause') {
    fireEvent(window, new Event('arkade-native-paused'))
    return () => fireEvent(window, new Event('arkade-native-resumed'))
  }
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  fireEvent(document, new Event('visibilitychange'))
  return () => {
    visibility.mockReturnValue('visible')
    fireEvent(document, new Event('visibilitychange'))
    visibility.mockRestore()
  }
}

describe('native state backup controls', () => {
  it.each(backgroundCases)(
    'clears unsubmitted $mode passwords on $event and waits for fresh entry',
    async ({ mode, event }) => {
      const restored = vi.fn()
      render(<NativeStateBackup mode={mode} onRestored={restored} />)
      const exporting = mode === 'export'
      fireEvent.click(
        screen.getByRole('button', { name: `${exporting ? 'Export' : 'Restore'} encrypted wallet backup` }),
      )
      const password = screen.getByLabelText('Backup password')
      fireEvent.change(password, { target: { value: 'local backup password' } })
      if (exporting)
        fireEvent.change(screen.getByLabelText('Confirm backup password'), {
          target: { value: 'local backup password' },
        })
      else fireEvent.click(screen.getByRole('checkbox'))
      fireEvent.click(screen.getAllByRole('button', { name: 'Toggle visibility' })[0])
      expect(password).toHaveAttribute('type', 'text')
      fireEvent(document, new Event('visibilitychange'))
      expect(password).toHaveValue('local backup password')
      const resume = background(event)
      try {
        expect(password).toHaveValue('')
        expect(password).toHaveAttribute('type', 'password')
        if (exporting) expect(screen.getByLabelText('Confirm backup password')).toHaveValue('')
        else expect(screen.getByRole('checkbox')).toBeChecked()
        expect(screen.getByRole('dialog')).toBeInTheDocument()
        expect(mocks.exportState).not.toHaveBeenCalled()
        expect(mocks.importState).not.toHaveBeenCalled()
      } finally {
        resume()
      }
      expect(password).toHaveValue('')
      fireEvent.change(password, { target: { value: 'fresh backup password' } })
      if (exporting)
        fireEvent.change(screen.getByLabelText('Confirm backup password'), {
          target: { value: 'fresh backup password' },
        })
      fireEvent.click(
        screen.getByRole('button', { name: exporting ? 'Encrypt and save file' : 'Choose backup and restore' }),
      )
      if (exporting) await screen.findByText(saved)
      else await waitFor(() => expect(restored).toHaveBeenCalledOnce())
      expect(exporting ? mocks.exportState : mocks.importState).toHaveBeenCalledExactlyOnceWith('fresh backup password')
      expect(exporting ? mocks.importState : mocks.exportState).not.toHaveBeenCalled()
    },
  )

  it.each(backgroundCases)('preserves submitted $mode ownership across $event', async ({ mode, event }) => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => (finish = resolve))
    const exporting = mode === 'export'
    const submitted = exporting ? mocks.exportState : mocks.importState
    submitted.mockReturnValueOnce(pending)
    const restored = vi.fn()
    render(<NativeStateBackup mode={mode} onRestored={restored} />)
    fireEvent.click(screen.getByRole('button', { name: `${exporting ? 'Export' : 'Restore'} encrypted wallet backup` }))
    fireEvent.change(screen.getByLabelText('Backup password'), { target: { value: 'local backup password' } })
    if (exporting)
      fireEvent.change(screen.getByLabelText('Confirm backup password'), {
        target: { value: 'local backup password' },
      })
    else fireEvent.click(screen.getByRole('checkbox'))
    const submit = screen.getByRole('button', {
      name: exporting ? 'Encrypt and save file' : 'Choose backup and restore',
    })
    fireEvent.click(submit)
    const resume = background(event)
    try {
      expect(screen.getByLabelText('Backup password')).toBeDisabled()
      expect(submit).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
      fireEvent.click(submit)
      expect(submitted).toHaveBeenCalledExactlyOnceWith('local backup password')
      if (exporting) expect(screen.queryByText(saved)).toBeNull()
      else {
        expect(restored).not.toHaveBeenCalled()
        expect(screen.getByRole('checkbox')).toBeChecked()
      }
    } finally {
      resume()
    }
    await act(async () => finish())
    if (exporting) expect(await screen.findByText(saved)).toBeInTheDocument()
    else await waitFor(() => expect(restored).toHaveBeenCalledOnce())
    expect(submitted).toHaveBeenCalledExactlyOnceWith('local backup password')
    expect(exporting ? mocks.importState : mocks.exportState).not.toHaveBeenCalled()
  })

  it('keeps native file operations out of the browser wallet', () => {
    mocks.native = false
    const { container } = render(<NativeStateBackup mode='export' />)
    expect(container).toBeEmptyDOMElement()
  })

  it('requires a long confirmed password and saves only after an explicit action', async () => {
    render(<NativeStateBackup mode='export' />)
    expect(mocks.exportState).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Export encrypted wallet backup' }))
    expect(screen.getByRole('dialog', { name: 'Back up wallet' })).toBeInTheDocument()
    expect(screen.getByText(/Saving pauses your wallet/)).toBeInTheDocument()
    expect(screen.getByLabelText('Backup password')).toHaveAttribute('type', 'password')
    expect(screen.getByLabelText('Confirm backup password')).toHaveAttribute('type', 'password')
    fireEvent.click(screen.getByRole('button', { name: 'Encrypt and save file' }))
    expect(screen.getByText('Use a backup password with at least 12 characters.')).toBeInTheDocument()
    const input = screen.getByPlaceholderText('At least 12 characters')
    expect(input).toHaveAttribute('type', 'password')
    fireEvent.change(input, { target: { value: 'local backup password' } })
    fireEvent.change(screen.getByPlaceholderText('Repeat your backup password'), {
      target: { value: 'different password' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Encrypt and save file' }))
    expect(screen.getByText('Passwords must match')).toBeInTheDocument()
    expect(mocks.exportState).not.toHaveBeenCalled()
    fireEvent.change(screen.getByPlaceholderText('Repeat your backup password'), {
      target: { value: 'local backup password' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Encrypt and save file' }))
    await waitFor(() => expect(mocks.exportState).toHaveBeenCalledWith('local backup password'))
    expect(await screen.findByText(saved)).toBeInTheDocument()
  })

  it('explains the original password requirement and reloads only after restoration completes', async () => {
    let finish!: () => void
    mocks.importState.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    const restored = vi.fn()
    render(<NativeStateBackup mode='import' onRestored={restored} />)
    fireEvent.click(screen.getByRole('button', { name: 'Restore encrypted wallet backup' }))
    expect(screen.getByText(/You will still need the original wallet password if you set one/)).toHaveTextContent(
      'If you use a hardware wallet, you will need it to sign payments.',
    )
    fireEvent.change(screen.getByPlaceholderText('At least 12 characters'), {
      target: { value: 'local backup password' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Choose backup and restore' }))
    expect(screen.getByText('Confirm that you have the original wallet password if you set one.')).toBeInTheDocument()
    expect(mocks.importState).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Choose backup and restore' }))
    expect(mocks.importState).toHaveBeenCalledWith('local backup password')
    expect(restored).not.toHaveBeenCalled()
    expect(screen.getByRole('checkbox')).toBeDisabled()
    expect(screen.getByLabelText('Backup password')).toBeDisabled()
    finish()
    await waitFor(() => expect(restored).toHaveBeenCalledOnce())
  })

  it('keeps the confirmed password unchanged while the wallet is saved', async () => {
    const user = userEvent.setup()
    let finish!: () => void
    const exportState = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    render(<NativeStateBackup mode='export' exportState={exportState} />)
    fireEvent.click(screen.getByRole('button', { name: 'Export encrypted wallet backup' }))
    const password = screen.getByLabelText('Backup password')
    const confirmation = screen.getByLabelText('Confirm backup password')
    fireEvent.change(password, { target: { value: 'local backup password' } })
    fireEvent.change(confirmation, { target: { value: 'local backup password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Encrypt and save file' }))
    password.focus()
    await user.type(password, ' changed', { skipClick: true })
    confirmation.focus()
    await user.type(confirmation, ' changed', { skipClick: true })
    expect(password).toHaveValue('local backup password')
    expect(confirmation).toHaveValue('local backup password')
    expect(password).toBeDisabled()
    expect(confirmation).toBeDisabled()
    finish()
    expect(await screen.findByText(saved)).toBeInTheDocument()
    expect(exportState).toHaveBeenCalledExactlyOnceWith('local backup password')
    expect(mocks.exportState).not.toHaveBeenCalled()
  })

  it('keeps errors visible without claiming a successful restore', async () => {
    mocks.importState.mockRejectedValueOnce(
      new Error('The backup password is incorrect, or the backup file was changed.'),
    )
    const restored = vi.fn()
    render(<NativeStateBackup mode='import' onRestored={restored} />)
    fireEvent.click(screen.getByRole('button', { name: 'Restore encrypted wallet backup' }))
    fireEvent.change(screen.getByPlaceholderText('At least 12 characters'), {
      target: { value: 'local backup password' },
    })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Choose backup and restore' }))
    expect(
      await screen.findByText('The backup password is incorrect, or the backup file was changed.'),
    ).toBeInTheDocument()
    expect(restored).not.toHaveBeenCalled()
  })

  it.each([
    { failure: 'stops halfway', before: false, after: true, reloads: 1 },
    { failure: 'has written nothing', before: false, after: false, reloads: 0 },
    { failure: 'was the next attempt', before: true, after: true, reloads: 0 },
  ])('restarts into the recovery only after a restore that $failure', async ({ before, after, reloads }) => {
    const reload = vi.fn()
    vi.stubGlobal('location', { reload })
    mocks.pending.mockReturnValue(before)
    mocks.importState.mockImplementationOnce(async () => {
      mocks.pending.mockReturnValue(after)
      throw new Error('Vault unavailable')
    })
    render(<NativeStateBackup mode='import' />)
    fireEvent.click(screen.getByRole('button', { name: 'Restore encrypted wallet backup' }))
    fireEvent.change(screen.getByLabelText('Backup password'), { target: { value: 'local backup password' } })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Choose backup and restore' }))
    expect(await screen.findByText('Vault unavailable')).toBeInTheDocument()
    expect(reload).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(reload).toHaveBeenCalledTimes(reloads)
    vi.unstubAllGlobals()
  })

  it('shows why an export failed and lets the user try again', async () => {
    mocks.exportState.mockRejectedValueOnce(new Error('Payments still draining'))
    render(<NativeStateBackup mode='export' />)
    fireEvent.click(screen.getByRole('button', { name: 'Export encrypted wallet backup' }))
    fireEvent.change(screen.getByPlaceholderText('At least 12 characters'), {
      target: { value: 'local backup password' },
    })
    fireEvent.change(screen.getByPlaceholderText('Repeat your backup password'), {
      target: { value: 'local backup password' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Encrypt and save file' }))
    expect(await screen.findByText('Payments still draining')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Encrypt and save file' }))
    expect(await screen.findByText(saved)).toBeInTheDocument()
  })

  it('quietly handles native file-picker cancellation', async () => {
    mocks.exportState.mockRejectedValueOnce(new Error('USER_CANCELLED'))
    render(<NativeStateBackup mode='export' />)
    fireEvent.click(screen.getByRole('button', { name: 'Export encrypted wallet backup' }))
    fireEvent.change(screen.getByPlaceholderText('At least 12 characters'), {
      target: { value: 'local backup password' },
    })
    fireEvent.change(screen.getByPlaceholderText('Repeat your backup password'), {
      target: { value: 'local backup password' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Encrypt and save file' }))
    await waitFor(() => expect(screen.queryByPlaceholderText('At least 12 characters')).toBeNull())
    expect(screen.queryByTestId('error-message')).toBeNull()
    expect(screen.queryByText(saved)).toBeNull()
  })
})
