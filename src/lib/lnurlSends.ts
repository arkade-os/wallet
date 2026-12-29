import { createLnurlSendTracker, sentActivityResolver } from '@arkade-os/lnurl-client/arkade'
import { createLocalStorageLnurlSentPaymentStore } from '@arkade-os/lnurl-client/browser'
import type { ActivityResolver, PaymentHandle, RouteQuote } from '@arkade-os/sdk'
import { pendingConfirmations } from './lnurlConfirmations'
import { consoleError } from './logs'
import { LNURL_SENDS_STORAGE_KEY } from './storageKeys'

const tracker = createLnurlSendTracker(createLocalStorageLnurlSentPaymentStore(LNURL_SENDS_STORAGE_KEY), {
  confirmations: pendingConfirmations,
  onError: (error) => consoleError(error, 'Failed to record lnurl send'),
})

export const lnurlSends = tracker.all
export const subscribeLnurlSends = tracker.subscribe

export function recordLnurlSend(handle: PaymentHandle, quote: RouteQuote, target: string, ownsReceipt?: () => boolean) {
  if (!ownsReceipt) return tracker.record(handle, quote, target)
  // A reset in another tab cannot unsubscribe this tracker. Forward terminal status for cleanup only.
  const scoped: PaymentHandle = {
    ...handle,
    subscribe: (notify) => handle.subscribe((update) => notify(ownsReceipt() ? update : { status: update.status })),
  }
  return tracker.record(scoped, quote, target)
}

export const watchLnurlConfirmation = tracker.watch
export const resumeLnurlConfirmations = tracker.resume
export const markLnurlReceiverConfirmed = tracker.mark
export const forgetLnurlSends = tracker.forget
export const createSentActivityResolver = (): ActivityResolver => sentActivityResolver(lnurlSends)
