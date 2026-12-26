import { readFileSync } from 'fs'
import ReactDOM from 'react-dom/client'
import { expect, it, vi } from 'vitest'

it.each([
  ['Arkade Cash', '/#arkadecash1voucher'],
  ['a connect link', `/link?uri=${encodeURIComponent('web+arkade:arkade%2Bwalletauth%3A%2F%2Fab%3Frelay%3Dwss')}`],
])('adds the analytics script only after %s has left the tab', { timeout: 60_000 }, async (_what, launchUrl) => {
  vi.resetModules()
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  )
  document.body.innerHTML = '<div id="root"></div>'
  window.history.replaceState(null, '', launchUrl)
  const entries = window.history.length
  const added: { script: HTMLScriptElement; url: string }[] = []
  vi.spyOn(document.head, 'append').mockImplementation((node) => {
    const { pathname, search, hash } = window.location
    added.push({ script: node as HTMLScriptElement, url: pathname + search + hash })
  })

  // The real root, because the order of its effects is the protection.
  const createRoot = vi.spyOn(ReactDOM, 'createRoot')
  await import('../index')
  await vi.waitFor(() => expect(added).toHaveLength(1), { timeout: 30_000 })
  createRoot.mock.results[0].value.unmount()

  expect(added[0].url).toBe('/')
  // The Back button would bring an older entry with the link back into the URL.
  expect(window.history.length).toBe(entries)
  expect(added[0].script.src).toBe('https://plausible.io/js/script.js')
  expect(added[0].script.getAttribute('data-domain')).toBe('arkade.money')
  expect(readFileSync('index.html', 'utf8')).not.toContain('plausible.io')
})
