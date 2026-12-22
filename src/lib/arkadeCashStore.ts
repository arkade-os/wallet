import type { CashRecordStore } from './arkadeCashTransfer'
import { cashSecretCipher } from './arkadeCashSecret'
import { translate } from './i18n'
import { getActiveLanguage } from './language'

const t = (key: string, params?: Record<string, string | number>): string => translate(getActiveLanguage(), key, params)

export const encryptedSecretStorage = (seckey: Uint8Array): CashRecordStore => {
  const cipher = cashSecretCipher(seckey)
  return {
    save: async (records) => localStorage.setItem('arkade-cash', cipher.encrypt(JSON.stringify(records))),
    load: async () => {
      const stored = localStorage.getItem('arkade-cash')
      if (!stored) return []
      const parsed: unknown = JSON.parse(cipher.decrypt(stored))
      if (
        !Array.isArray(parsed) ||
        parsed.some((record) => typeof record?.id !== 'string' || !['issued', 'claimed'].includes(record?.action))
      ) {
        throw new Error(t('cash.savedVouchersAreFromAnotherWallet'))
      }
      if (parsed.some((record) => typeof record.token === 'string' && !/^t?arkadecash1/.test(record.token))) {
        localStorage.removeItem('arkade-cash')
        throw new Error(t('cash.savedVoucherDataIsInvalid'))
      }
      return parsed
    },
    clear: async () => localStorage.removeItem('arkade-cash'),
  }
}
