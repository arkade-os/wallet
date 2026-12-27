import { protocolFragment } from '../appIntent'

const STORAGE_KEY = 'arkade-connect-link'
let unsavedLink: string | undefined

/** The scheme and the app's key. People and keyboards change their case, the parameters after them must stay as they are. */
const HEAD = /^arkade\+walletauth(?:\+[a-z0-9]+)?:\/\/[^?#]*/i

/** An escape without its end. A link that was cut off there is still a link, and the user has to hear that it is broken. */
const CUT_ESCAPE = /%.?$/

/** A web page carries the link in `/link?uri=` or in its hash. */
const unwrapPage = (text: string): string => {
  if (!/^https?:/i.test(text)) return text
  const url = new URL(text)
  return (/^\/link\/?$/.test(url.pathname) && url.searchParams.get('uri')) || url.hash
}

/** The raw connect link, whatever form it comes in. This only recognises it, @arkade-os/connect checks it. */
export const connectLink = (text: string): string | undefined => {
  try {
    const found = unwrapPage(text.trim()).replace(CUT_ESCAPE, '')
    const wrapped = protocolFragment(found)?.slice('web+arkade:'.length) ?? found
    // Some browsers decode a hash once more. Decoding the raw link would break the escapes in its own parameters.
    const link = HEAD.test(wrapped) ? wrapped : decodeURIComponent(wrapped.replace(CUT_ESCAPE, ''))
    return HEAD.test(link) ? link.replace(HEAD, (head) => head.toLowerCase()) : undefined
  } catch {
    return undefined
  }
}

/** Moves a connect link out of the URL, where analytics, error reports and other launch links would meet it.
 * The copy lasts as long as the tab, because the wallet reloads by itself. */
const takeLink = (): string | undefined => {
  const link = connectLink(window.location.href)
  if (!link) return undefined
  // DevModeProvider reads and removes this one.
  const dev = new URLSearchParams(window.location.search).get('dev')
  window.history.replaceState(window.history.state, '', dev ? `/?${new URLSearchParams({ dev })}` : '/')
  clearPendingLink()
  try {
    sessionStorage.setItem(STORAGE_KEY, link)
  } catch {
    // A full or disabled session store must not prevent the wallet from starting.
    unsavedLink = link
  }
  return link
}

const lateListeners = new Set<(link: string) => void>()

/** A link opened in a tab where the wallet already runs only changes the hash. */
const onPopState = (event: PopStateEvent) => {
  const link = takeLink()
  if (!link) return
  // NavigationProvider takes every popstate for a step back.
  event.stopImmediatePropagation()
  lateListeners.forEach((listener) => listener(link))
}

/** Must run before anything else listens to popstate: browsers call the listeners in the order they were added. */
export const takeLaunchLink = (): void => {
  takeLink()
  window.addEventListener('popstate', onPopState)
}

export const onLateLink = (listener: (link: string) => void): (() => void) => {
  lateListeners.add(listener)
  return () => void lateListeners.delete(listener)
}

export const pendingLink = (): string | undefined => {
  if (unsavedLink) return unsavedLink
  try {
    return sessionStorage.getItem(STORAGE_KEY) ?? undefined
  } catch {
    return undefined
  }
}

export const browserLink = (): string => {
  const link = pendingLink()
  return link
    ? `${window.location.origin}/#${encodeURIComponent(`web+arkade:${encodeURIComponent(link)}`)}`
    : window.location.href
}

export const clearPendingLink = (): void => {
  unsavedLink = undefined
  try {
    sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // The browser may have blocked session storage.
  }
}
