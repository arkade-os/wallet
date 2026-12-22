import { protocolFragment } from '../appIntent'

const STORAGE_KEY = 'arkade-connect-link'

/** The scheme and the app's key. People and keyboards change their case, the parameters after them must stay as they are. */
const HEAD = /^arkade\+walletauth(?:\+[a-z0-9]+)?:\/\/[^?#]*/i

/** A web page carries the link in `/link?uri=` or in its hash. */
const unwrapPage = (text: string): string => {
  if (!/^https?:/i.test(text)) return text
  const url = new URL(text)
  return (/^\/link\/?$/.test(url.pathname) && url.searchParams.get('uri')) || url.hash
}

/** The raw connect link, whatever form it comes in. This only recognises it, @arkade-os/connect checks it. */
export const connectLink = (text: string): string | undefined => {
  try {
    const found = unwrapPage(text.trim())
    const wrapped = protocolFragment(found)?.slice('web+arkade:'.length) ?? found
    // Some browsers decode a hash once more. Decoding the raw link would break the escapes in its own parameters.
    const link = HEAD.test(wrapped) ? wrapped : decodeURIComponent(wrapped)
    return HEAD.test(link) ? link.replace(HEAD, (head) => head.toLowerCase()) : undefined
  } catch {
    return undefined
  }
}

/** Moves a connect link out of the URL, where analytics, error reports and other launch links would meet it.
 * The copy lasts as long as the tab, because the wallet reloads by itself. */
export const takeLaunchLink = (): string | undefined => {
  const link = connectLink(window.location.href)
  if (!link) return undefined
  window.history.replaceState(window.history.state, '', '/')
  sessionStorage.setItem(STORAGE_KEY, link)
  return link
}

export const pendingLink = (): string | undefined => sessionStorage.getItem(STORAGE_KEY) ?? undefined

export const clearPendingLink = (): void => sessionStorage.removeItem(STORAGE_KEY)

/** A link opened in a tab where the wallet already runs only changes the hash. */
export const onLateLink = (listener: (link: string) => void): (() => void) => {
  const onHashChange = () => {
    const link = takeLaunchLink()
    if (link) listener(link)
  }
  window.addEventListener('hashchange', onHashChange)
  return () => window.removeEventListener('hashchange', onHashChange)
}
