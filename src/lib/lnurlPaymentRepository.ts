import {
  createLnurlPaymentRepository as createRepository,
  clearLnurlPaymentsForReset as clearForReset,
  type LnurlPaymentStore,
  type LnurlPaymentRepository,
  type LnurlPaymentWatermarkStore,
  type PaymentSyncStore,
} from '@arkade-os/lnurl-client'
import {
  createIndexedDbLnurlPaymentStore,
  createLocalStorageLnurlWatermarkStore,
} from '@arkade-os/lnurl-client/browser'
import { lnurlActivityResolver } from '@arkade-os/lnurl-client/arkade'
import type { ActivityResolver } from '@arkade-os/sdk'
import { LNURL_WATERMARKS_STORAGE_KEY } from './storageKeys'
import { guardWalletReset } from './storage'

const indexedDbLnurlPaymentStore = createIndexedDbLnurlPaymentStore()
const localStorageWatermarks = createLocalStorageLnurlWatermarkStore(LNURL_WATERMARKS_STORAGE_KEY)

export const createLnurlPaymentRepository = (
  store: LnurlPaymentStore = indexedDbLnurlPaymentStore,
  watermarks: LnurlPaymentWatermarkStore = localStorageWatermarks,
): LnurlPaymentRepository => createRepository(store, watermarks)

export const lnurlPaymentRepository = createLnurlPaymentRepository()

export const clearLnurlPaymentsForReset = (
  repository: ReturnType<typeof createLnurlPaymentRepository> = lnurlPaymentRepository,
  checkPayments?: () => void,
): Promise<void> => {
  if (!checkPayments) return clearForReset(repository)
  const guard = guardWalletReset(checkPayments)
  return clearForReset({
    ...repository,
    reopenWrites: () => (guard.current() ? repository.reopenWrites() : repository.closeWrites()),
    clear: async () => {
      const payments = await repository.all()
      const watermarks = localStorage.getItem(LNURL_WATERMARKS_STORAGE_KEY)
      guard.validate()
      try {
        await repository.clear()
        guard.validate(true)
      } catch (error) {
        try {
          if (guard.current() && payments.length) {
            repository.reopenWrites()
            await repository.upsert(payments)
          }
          // Advancing the cursor without its rows would make sync skip the missing payments.
          if (guard.current() && watermarks !== null) localStorage.setItem(LNURL_WATERMARKS_STORAGE_KEY, watermarks)
        } catch (restoreError) {
          console.error('Failed to restore LNURL history after reset was blocked', restoreError)
        }
        throw error
      }
    },
  })
}

export const createLnurlActivityResolver = (
  repository: ReturnType<typeof createLnurlPaymentRepository> = lnurlPaymentRepository,
): ActivityResolver => lnurlActivityResolver(() => repository.all())

export const lnurlPaymentSyncStore: PaymentSyncStore = lnurlPaymentRepository
