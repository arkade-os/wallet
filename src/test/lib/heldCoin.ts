import { CSVMultisigTapscript, MultisigTapscript, VtxoScript, type ExtendedVirtualCoin } from '@arkade-os/sdk'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
const OWNER = new Uint8Array(32).fill(7)
const ARK_SERVER = new Uint8Array(32).fill(6)
export const ownerKey = schnorr.getPublicKey(OWNER)
const tree = new VtxoScript([
  MultisigTapscript.encode({ pubkeys: [ownerKey, schnorr.getPublicKey(ARK_SERVER)] }).script,
  CSVMultisigTapscript.encode({
    timelock: { type: 'blocks', value: 144n },
    pubkeys: [ownerKey],
  }).script,
])
export const heldOwnerKey = hex.encode(ownerKey)
export const heldCoinFixture = (fill: string, value: number) =>
  ({
    txid: fill.repeat(32),
    vout: 0,
    value,
    script: hex.encode(tree.pkScript),
    tapTree: tree.encode(),
    forfeitTapLeafScript: tree.leaves[0],
    intentTapLeafScript: tree.leaves[0],
    expiresAtHeight: 900_000,
    createdAt: new Date(0),
    status: { confirmed: false },
    isSpent: false,
    isSwept: false,
    isUnrolled: false,
    isPreconfirmed: true,
    spentBy: '',
    commitmentTxIds: [],
  }) as unknown as ExtendedVirtualCoin
