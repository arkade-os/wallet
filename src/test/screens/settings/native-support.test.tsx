import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import Support from '../../../screens/Settings/Support'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('opens configured support outside the native webview without wallet information', () => {
  vi.stubGlobal('__ARKADE_NATIVE__', { version: 1, platform: 'android' })
  vi.stubEnv('VITE_CHATWOOT_BASE_URL', 'https://support.example.com')
  vi.stubEnv('VITE_CHATWOOT_WEBSITE_TOKEN', 'public-site')
  const open = vi.fn()
  vi.stubGlobal('open', open)
  render(<Support />)
  fireEvent.click(screen.getByRole('button', { name: /open support chat/i }))
  expect(open).toHaveBeenCalledWith(
    'https://support.example.com/widget?website_token=public-site',
    '_blank',
    'noopener,noreferrer',
  )
})
