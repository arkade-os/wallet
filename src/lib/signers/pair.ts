import {
  CLTVMultisigTapscript,
  ConditionMultisigTapscript,
  CSVMultisigTapscript,
  MultisigTapscript,
  P2A,
  Proof,
  Transaction,
  VtxoScript,
  VtxoTaprootTree,
} from '@arkade-os/sdk'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { Script } from '@scure/btc-signer'
import { equalBytes } from '@scure/btc-signer/utils.js'
import { translate } from '../i18n'
import { getActiveLanguage } from '../language'
import { prepareSigning } from './prepare'
import {
  SignerError,
  type SignatureSlot,
  type SignerCapability,
  type SignerDriver,
  type SignerLink,
  type SignerRecordV1,
} from './types'

const SAMPLE_TEXT = 'Arkade hardware wallet check'

const t = (key: string): string => translate(getActiveLanguage(), key)

const random = (length: number): Uint8Array => crypto.getRandomValues(new Uint8Array(length))

/**
 * With its own tag this is never the digest of a transaction. It is new for each signature, because ECDSA and Schnorr
 * over the same digest could share a nonce, and that would give the key away.
 */
const sampleMessage = (needs: SignerCapability): SignatureSlot => ({
  needs,
  digest: schnorr.utils.taggedHash(SAMPLE_TEXT, random(32)),
})

/** Every leaf, both transaction versions and an ownership proof, all from coins that do not exist. */
function sampleTransactions(key: Uint8Array): Transaction[] {
  const pubkeys = [key, schnorr.getPublicKey(random(32))]
  const conditionScript = Script.encode(['SIZE', 32, 'EQUALVERIFY', 'HASH160', random(20), 'EQUAL'])
  const exit = CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 144n }, pubkeys: [key] }).script
  const spend = MultisigTapscript.encode({ pubkeys }).script
  const refund = CLTVMultisigTapscript.encode({ absoluteTimelock: 500n, pubkeys }).script
  const claim = ConditionMultisigTapscript.encode({ conditionScript, pubkeys }).script
  const contract = new VtxoScript([spend, exit, refund, claim])
  const coin = (script: Uint8Array) => ({
    txid: random(32),
    index: 0,
    sequence: 144,
    witnessUtxo: { script: contract.pkScript, amount: 1_000n },
    tapLeafScript: [contract.findLeaf(hex.encode(script))],
    unknown: [VtxoTaprootTree.encode(contract.encode())],
  })
  const payment = new Transaction({ version: 3, lockTime: 500 })
  for (const script of contract.scripts) payment.addInput(coin(script))
  payment.addOutput({ script: contract.pkScript, amount: 4_000n })
  payment.addOutput(P2A)
  const sweep = new Transaction({ version: 2 })
  sweep.addInput(coin(exit))
  sweep.addOutput({ script: contract.pkScript, amount: 900n })
  return [payment, sweep, Proof.create(SAMPLE_TEXT, [coin(spend)])]
}

function sampleJob({ signs }: SignerDriver, publicKey: Uint8Array): { slots: SignatureSlot[]; psbts?: Uint8Array[] } {
  // To such a device every digest looks the same, so one signature proves payments and ownership proofs.
  if (signs === 'digest') return { slots: [sampleMessage('tapscript')] }
  const requests = sampleTransactions(publicKey.slice(1)).map((tx) => ({ tx }))
  return prepareSigning(requests, publicKey).job
}

/** A card that stays in a reader must not answer for the next one. */
async function refuse(link: SignerLink, reason: SignerError): Promise<never> {
  await link.close()
  throw reason
}

/** Runs inside `link.run`. With `expectedKey` (33 bytes) it accepts only that key. */
export async function proveSigner(link: SignerLink, expectedKey?: Uint8Array): Promise<SignerRecordV1> {
  const { publicKey, capabilities, driverState } = await link.connect()
  if (expectedKey && !equalBytes(publicKey, expectedKey))
    return refuse(link, new SignerError('wrong-signer', t('smartcard.otherKey')))
  const proved: SignerCapability[] = ['tapscript', 'ownership-proof']
  if (!proved.every((needed) => capabilities.includes(needed)))
    return refuse(link, new SignerError('unsupported', t('smartcard.cannotSignAll')))

  const job = sampleJob(link.driver, publicKey)
  if (capabilities.includes('ecdsa')) {
    proved.push('ecdsa')
    job.slots.push(sampleMessage('ecdsa'))
  }
  await link.sign(job, 'wallet')
  return { version: 1, driver: link.driver.id, publicKey: hex.encode(publicKey), capabilities: proved, driverState }
}
