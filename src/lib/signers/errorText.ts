import { extractError } from '../error'
import { signerErrorOf } from './types'

/** Empty after a cancel: the user knows that. */
export function signerErrorText(error: unknown): string {
  const signerError = signerErrorOf(error)
  if (!signerError) return extractError(error)
  return signerError.kind === 'cancelled' || signerError.kind === 'refused' ? '' : signerError.message
}
