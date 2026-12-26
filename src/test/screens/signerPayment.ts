import { act, waitFor } from '@testing-library/react'
import { expect } from 'vitest'
import { createSignerLink } from '../../lib/signers/link'
import type { SignerTransport, SignerUser } from '../../lib/signers/types'
import { fakeDevice, recordOf } from '../lib/signers/fakes'

export function cardPayment(approval: SignerTransport['approval'] = 'job') {
  const device = fakeDevice({ approval })
  const signerLink = createSignerLink({ driver: device.driver, network: 'regtest' })
  const signer = recordOf(device.card!)
  signerLink.adopt(signer)
  const prompt = async (wrong = false) => {
    await waitFor(() => expect(signerLink.getSnapshot().prompt).toMatchObject({ kind: 'pin', wrong }))
    const step = signerLink.getSnapshot().prompt
    if (step?.kind !== 'pin') throw new Error('Expected the PIN prompt')
    return step
  }
  return {
    device,
    context: { wallet: { signer, nextRollover: 0 }, signerLink },
    prompt,
    async cancel() {
      await prompt()
      await act(async () => signerLink.cancel())
    },
    async approve(wrong = false) {
      const pin = await prompt(wrong)
      await act(async () => pin.submit(device.card?.pin ?? '1234'))
    },
    async sign(by: SignerUser = 'wallet') {
      await signerLink.sign({ slots: [{ needs: 'tapscript', digest: new Uint8Array(32) }] }, by)
    },
  }
}
