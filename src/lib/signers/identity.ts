import { TreeSignerSession, type BatchSignableIdentity, type SignRequest, type Transaction } from '@arkade-os/sdk'
import { addSignatures, prepareSigning } from './prepare'
import { SignerError, type SignerLink, type SignerUser } from './types'

/**
 * The key of a hardware wallet for the SDK. A plain object, because the SDK copies identities with `{ ...identity }`.
 * It looks for more abilities by name (`toHex`, `descriptor`, `signSchnorrDeterministic`), so they must not be here.
 */
export function signerIdentity(link: SignerLink, publicKey: Uint8Array, by: SignerUser): BatchSignableIdentity {
  const key = Uint8Array.from(publicKey)

  async function signMultiple(requests: SignRequest[]): Promise<Transaction[]> {
    const prepared = prepareSigning(requests, key)
    return addSignatures(prepared, key, await link.sign(prepared.job, by))
  }

  return {
    compressedPublicKey: async () => key.slice(),
    xOnlyPublicKey: async () => key.slice(1),
    /** A software key for one tree, as in software wallets. */
    signerSession: () => TreeSignerSession.random(),
    signMultiple,
    sign: async (tx, inputIndexes) => (await signMultiple([{ tx, inputIndexes }]))[0],
    async signMessage(message, type) {
      if (type !== 'ecdsa' || message.length !== 32) throw new SignerError('unsupported')
      const [signature] = await link.sign({ slots: [{ needs: 'ecdsa', digest: Uint8Array.from(message) }] }, by)
      return signature
    },
  }
}
