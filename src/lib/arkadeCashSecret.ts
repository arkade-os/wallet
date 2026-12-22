import { getPublicKey, nip44 } from 'nostr-tools'
import { translate } from './i18n'
import { getActiveLanguage } from './language'

const t = (key: string, params?: Record<string, string | number>): string => translate(getActiveLanguage(), key, params)

export function cashSecretCipher(seckey: Uint8Array) {
  if (seckey.length !== 32) throw new Error(t('cash.invalidEncryptionKey'))
  const key = nip44.getConversationKey(seckey, getPublicKey(seckey))
  return {
    encrypt(data: string): string {
      return nip44.encrypt(data, key)
    },
    decrypt(data: string): string {
      return nip44.decrypt(data, key)
    },
  }
}
