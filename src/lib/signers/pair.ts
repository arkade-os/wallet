import type { SignerLink, SignerRecordV1 } from './types'

/** Runs inside `link.run`. With `expectedKey` (33 bytes) it accepts only that key. */
export async function proveSigner(_link: SignerLink, _expectedKey?: Uint8Array): Promise<SignerRecordV1> {
  throw new Error('Not implemented')
}
