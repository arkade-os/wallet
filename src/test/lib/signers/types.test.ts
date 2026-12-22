import { RefundNotLocallyPossibleError } from '@arkade-os/swap/protocol'
import { describe, expect, it } from 'vitest'
import { canJoinBatchSwap, parseSignerRecord, SignerError, signerErrorOf } from '../../../lib/signers/types'

const record = {
  version: 1,
  driver: 'satochip',
  publicKey: `02${'ab'.repeat(32)}`,
  capabilities: ['tapscript', 'ownership-proof'],
  driverState: '{}',
}

describe('SignerError', () => {
  it('keeps a late refund open and says something to the user', () => {
    const error = new SignerError('absent')
    expect(error).toBeInstanceOf(RefundNotLocallyPossibleError)
    expect(error.reason).toBe('unsignable-wallet')
    expect(error.message).toBe('Your hardware wallet was not found. Connect it and try again.')
  })

  it('is found behind the errors of the SDK', () => {
    const error = new SignerError('locked', 'Wrong PIN', { triesLeft: 2, wrongPin: true })
    const wrapped = new Error('Failed to send', { cause: new Error('Signing failed', { cause: error }) })
    expect(signerErrorOf(wrapped)).toBe(error)
    expect(signerErrorOf(new Error('offline'))).toBeUndefined()
    expect(signerErrorOf('offline')).toBeUndefined()
  })
})

describe('parseSignerRecord', () => {
  it('returns a record of this version', () => {
    expect(parseSignerRecord(record)).toBe(record)
    expect(parseSignerRecord({ ...record, driverState: undefined })).toBeDefined()
  })

  it.each([
    undefined,
    null,
    'satochip',
    { ...record, version: 2 },
    { ...record, driver: undefined },
    { ...record, publicKey: 'ab'.repeat(32) },
    { ...record, capabilities: ['tapscript', 'musig2'] },
    { ...record, driverState: { path: 'm' } },
  ])('refuses %j', (value) => {
    expect(parseSignerRecord(value)).toBeUndefined()
  })
})

it('joins a batch swap only when no person has to act in time', () => {
  const reader = { id: 'smartcard', approval: 'session', enabled: true } as const
  expect(canJoinBatchSwap({ signs: 'digest' }, reader)).toBe(true)
  expect(canJoinBatchSwap({ signs: 'digest' }, { ...reader, id: 'nfc', approval: 'job' })).toBe(false)
  expect(canJoinBatchSwap({ signs: 'transaction' }, reader)).toBe(false)
  expect(canJoinBatchSwap({ signs: 'digest' })).toBe(false)
})
