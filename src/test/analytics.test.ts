import { readFileSync } from 'fs'
import { expect, it, vi } from 'vitest'

it('adds the analytics script only after the money has left the URL', { timeout: 60_000 }, async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  )
  document.body.innerHTML = '<div id="root"></div>'
  window.history.replaceState(null, '', '/#arkadecash1voucher')
  const added: { script: HTMLScriptElement; url: string }[] = []
  vi.spyOn(document.head, 'append').mockImplementation((node) => {
    added.push({ script: node as HTMLScriptElement, url: window.location.pathname + window.location.hash })
  })

  // The real root, because the order of its effects is the protection.
  await import('../index')
  await vi.waitFor(() => expect(added).toHaveLength(1), { timeout: 30_000 })

  expect(added[0].url).toBe('/')
  expect(added[0].script.src).toBe('https://plausible.io/js/script.js')
  expect(added[0].script.getAttribute('data-domain')).toBe('arkade.money')
  expect(readFileSync('index.html', 'utf8')).not.toContain('plausible.io')
})
