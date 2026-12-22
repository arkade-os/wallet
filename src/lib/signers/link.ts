import type { NetworkName } from '@arkade-os/sdk'
import type { SignerDriver, SignerLink } from './types'

export function createSignerLink(_options: { driver: SignerDriver; network: NetworkName }): SignerLink {
  throw new Error('Not implemented')
}
