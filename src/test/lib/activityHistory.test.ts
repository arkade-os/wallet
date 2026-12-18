import { beforeEach, describe, it, expect, vi } from 'vitest'

const consoleError = vi.hoisted(() => vi.fn())
vi.mock('../../lib/logs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/logs')>()),
  consoleError: (...args: unknown[]) => consoleError(...args),
}))
import { lnSwapLabel, lnurlLabel } from '../../lib/swapDisplay'
import { translate } from '../../lib/i18n'
import { Language } from '../../lib/types'
import {
  createDefaultActivityRegistry,
  ServiceWorkerWallet,
  TxType,
  type Activity,
  type ArkTransaction,
} from '@arkade-os/sdk'
import { activitiesToTxs, getActivities, mergeCashActivities } from '../../lib/activityHistory'
import { isBurn } from '../../lib/format'
import { ASSET_SWAP_ACTIVITY_KIND, swapRecordResolver, type LnSendView } from '../../lib/swapRecords'
import type { SwapRecord } from '@arkade-os/swap'
import { readAllTransactionActivityMetadata, saveTransactionActivityMetadata } from '../../lib/storage'
import type { ExitRecord } from '../../lib/exitHistory'
import type { TaxiActivity } from '../../lib/taxiActivity'
import type { WalletAssetSwap } from '../../lib/swapRepository'
import { lnurlActivityResolver, sentActivityResolver, type SentPayment } from '@arkade-os/lnurl-client/arkade'
import type { StoredPayment } from '@arkade-os/lnurl-client'

const t = (key: string, params?: Record<string, string | number>) => translate(Language.English, key, params)

beforeEach(() => localStorage.clear())

const arkTx = (arkTxid: string, over: Partial<ArkTransaction> = {}): ArkTransaction =>
  ({
    amount: 1000,
    createdAt: 1_700_000_000_000,
    settled: true,
    type: 'RECEIVED',
    ...over,
    key: { arkTxid, boardingTxid: '', commitmentTxid: '' },
  }) as ArkTransaction

const activity = (id: string, txs: ArkTransaction[], intent?: Activity['intent']): Activity => ({
  id,
  intent,
  txs,
  amount: 0,
  createdAt: txs[0].createdAt,
  settled: txs.every((tx) => tx.settled),
})

const swapIntent = (swapId: string): Activity['intent'] => ({
  kind: ASSET_SWAP_ACTIVITY_KIND,
  label: 'Swap',
  metadata: { swapId },
})

const swap = (over: Partial<WalletAssetSwap> = {}): WalletAssetSwap =>
  ({
    id: 'swap-1',
    fromAsset: 'btc',
    toAsset: 'f1'.repeat(34),
    fromAmount: '10000',
    toAmount: '992',
    swapAddress: 'tark1q...',
    swapPkScript: '5120' + 'ab'.repeat(32),
    offerHex: '0100',
    fundingTxid: 'funding-txid',
    status: 'pending',
    createdAt: 2_000,
    ...over,
  }) as WalletAssetSwap

const empty = { swaps: [], metadata: {} }

describe('activitiesToTxs', () => {
  it('keeps a locally refreshed voucher history alongside ordinary history', () => {
    const funding = arkTx('funding', { type: TxType.TxSent })
    const cash = {
      ...activity('arkade-cash:public-id', [funding], {
        kind: 'arkade-cash',
        metadata: { cashId: 'public-id', direction: 'issued' },
      }),
    }
    const ordinary = { ...activity('funding', [funding]) }
    expect(mergeCashActivities([ordinary, cash]).map((item) => item.id)).toEqual(['funding'])
    const [row] = activitiesToTxs(mergeCashActivities([ordinary, cash]), empty)
    expect(row.cash).toMatchObject({ id: 'public-id', direction: 'issued' })
  })

  it('keeps an independent ordinary row when a voucher shares its txid', () => {
    const funding = arkTx('shared', { type: TxType.TxSent })
    const cash = activity('arkade-cash:public-id', [funding], {
      kind: 'arkade-cash',
      metadata: { cashId: 'public-id', direction: 'issued' },
    })
    const ordinary = activity('batch', [funding])
    expect(mergeCashActivities([ordinary, cash]).map((item) => item.id)).toEqual(['batch'])
    expect(mergeCashActivities([ordinary, cash])[0].intent?.kind).toBe('arkade-cash')
  })

  it('maps an issued activity to its public voucher detail', () => {
    const [issued] = activitiesToTxs(
      [
        {
          ...activity('arkade-cash:public-id', [arkTx('funding', { type: TxType.TxSent })], {
            kind: 'arkade-cash',
            metadata: { cashId: 'public-id', direction: 'issued' },
            outcome: 'available',
          }),
          amount: -1000,
        },
      ],
      empty,
    )
    expect(issued).toMatchObject({ cash: { id: 'public-id', direction: 'issued' }, type: 'sent', amount: 1000 })
  })

  it('collapses a swap group into one row keyed on the activity id', () => {
    const fulfilled = swap({ status: 'fulfilled', spentTxid: 'fill-txid' })
    const fill = arkTx('fill-txid', { assets: [{ assetId: fulfilled.toAsset, amount: BigInt(54_321) }] })

    const txs = activitiesToTxs([activity('swap:swap-1', [arkTx('funding-txid'), fill], swapIntent('swap-1'))], {
      ...empty,
      swaps: [fulfilled],
    })

    expect(txs).toHaveLength(1)
    expect(txs[0]).toMatchObject({
      type: 'swap',
      historyKey: 'swap:swap-1',
      redeemTxid: 'fill-txid',
      assetSwap: { toAmount: BigInt(54_321), status: 'completed', fundingTxid: 'funding-txid', fillTxid: 'fill-txid' },
    })
  })

  it('emits one row per member for a group it does not collapse, with distinct keys', () => {
    const deposit = activity('boarding:abc', [arkTx('a'), arkTx('b')], { kind: 'boarding', label: 'Deposit' })

    const txs = activitiesToTxs([deposit], empty)

    expect(txs.map((tx) => tx.historyKey)).toEqual(['boarding:abc:a', 'boarding:abc:b'])
  })

  it('keeps keys distinct when members share a txid', () => {
    const deposit = activity('boarding:abc', [arkTx('a'), arkTx('a')], { kind: 'boarding', label: 'Deposit' })

    const txs = activitiesToTxs([deposit], empty)

    expect(txs.map((tx) => tx.historyKey)).toEqual(['boarding:abc:a', 'boarding:abc:a:1'])
  })

  it('falls back to plain member rows when the swap record is not there yet', () => {
    const txs = activitiesToTxs([activity('swap:swap-1', [arkTx('funding-txid')], swapIntent('swap-1'))], empty)

    expect(txs).toHaveLength(1)
    expect(txs[0]).toMatchObject({ type: 'received', historyKey: 'swap:swap-1:funding-txid' })
    expect(txs[0].assetSwap).toBeUndefined()
  })

  it('still builds the swap row while the fill tx is missing from history', () => {
    // the window between applySwaps writing spentTxid and the reload that
    // refetches history: the stored toAmount is the only received amount there is
    const cancelling = swap({ status: 'fulfilled', spentTxid: 'fill-txid' })

    const [tx] = activitiesToTxs([activity('swap:swap-1', [arkTx('funding-txid')], swapIntent('swap-1'))], {
      ...empty,
      swaps: [cancelling],
    })

    expect(tx.assetSwap).toMatchObject({ toAmount: BigInt(992), status: 'completed' })
  })

  it('grafts local metadata onto member rows by their txid', () => {
    const txs = activitiesToTxs([activity('a', [arkTx('a', { type: 'SENT' as ArkTransaction['type'] })])], {
      ...empty,
      metadata: { a: { destination: 'tark1dest', networkFee: 12, savedAt: 0 } },
    })

    expect(txs[0]).toMatchObject({ destination: 'tark1dest', networkFee: 12 })
  })

  it('takes a grouped row metadata from the funding member, not the first match', () => {
    const fulfilled = swap({ status: 'fulfilled', spentTxid: 'fill-txid' })
    const group = activity('swap:swap-1', [arkTx('fill-txid'), arkTx('funding-txid')], swapIntent('swap-1'))

    const [tx] = activitiesToTxs([group], {
      swaps: [fulfilled],
      metadata: {
        'fill-txid': { networkFee: 99, savedAt: 0 },
        'funding-txid': { networkFee: 12, destination: 'tark1dest', savedAt: 0 },
      },
    })

    expect(tx).toMatchObject({ networkFee: 12, destination: 'tark1dest' })
  })

  it('re-sorts the produced rows rather than trusting the builder order', () => {
    const older = activity('old', [arkTx('old', { createdAt: 1_000 })])
    const newer = activity('new', [arkTx('new', { createdAt: 9_000 })])

    expect(activitiesToTxs([older, newer], empty).map((tx) => tx.redeemTxid)).toEqual(['new', 'old'])
  })
})

describe('getActivities', () => {
  it('returns an empty list when the wallet call fails', async () => {
    const wallet = {
      getActivityHistory: async () => {
        throw new Error('offline')
      },
    }

    expect(await getActivities(wallet)).toEqual([])
  })
})

/**
 * The v2 records the client writes, reduced to what the resolver reads. Cast
 * rather than built through the package: nothing here exercises the record's
 * own invariants, and a full fixture would pin fields the resolver ignores.
 */
const offerRecord = (over: Record<string, unknown> = {}): SwapRecord =>
  ({
    id: 'swap-1',
    family: 'offer',
    status: 'pending',
    route: { give: { corridor: 'arkade' }, take: { corridor: 'arkade' } },
    fundingTxid: 'funding-txid',
    offerHex: '0100',
    swapAddress: 'tark1q...',
    swapPkScript: '5120' + 'ab'.repeat(32),
    give: { asset: 'arkade:mutinynet/slip44:0', amount: '10000' },
    take: { asset: 'arkade:mutinynet/asset:' + 'f1'.repeat(34), amount: '992' },
    fee: { asset: 'arkade:mutinynet/slip44:0', amount: '0' },
    createdAt: 2,
    updatedAt: 2,
    ...over,
  }) as unknown as SwapRecord

const corridorRecord = (over: Record<string, unknown> = {}): SwapRecord =>
  ({
    id: 'rfq:quote-1',
    family: 'rfq',
    lockupAddress: 'tark1qlockup',
    route: { give: { corridor: 'arkade' }, take: { corridor: 'lightning' } },
    kind: 'lightning_send',
    state: 'pending',
    rfqId: 'rfq-1',
    fundingTxid: 'ln-funding-txid',
    give: { asset: 'arkade:mutinynet/slip44:0', amount: '1030' },
    take: { asset: 'bolt11:mutinynet/slip44:0', amount: '1000' },
    fee: { asset: 'arkade:mutinynet/slip44:0', amount: '30' },
    createdAt: 2,
    updatedAt: 2,
    ...over,
  }) as unknown as SwapRecord

describe('swapRecordResolver', () => {
  it('groups the funding and spending txs of one swap and leaves the rest plain', async () => {
    const resolver = swapRecordResolver(async () => [offerRecord({ spentTxid: 'fill-txid' })])
    await resolver.prepare?.()

    expect(resolver.resolve(arkTx('funding-txid'))).toEqual([
      { groupId: 'swap:swap-1', kind: 'swap', label: 'Swap', metadata: { swapId: 'swap-1' } },
    ])
    expect(resolver.resolve(arkTx('fill-txid'))?.[0].groupId).toBe('swap:swap-1')
    expect(resolver.resolve(arkTx('unrelated'))).toBeUndefined()
  })

  it('labels a corridor group and keys it on the rfq id, not the swap id', async () => {
    // Both halves matter to the row builder: `swapKind` is what tells a
    // Lightning row from an asset swap row, and the rfq id is what the
    // ungrouped-send pass matches a stored send against.
    const resolver = swapRecordResolver(async () => [corridorRecord()])
    await resolver.prepare?.()

    expect(resolver.resolve(arkTx('ln-funding-txid'))).toEqual([
      {
        groupId: 'swap:rfq-1',
        kind: 'swap',
        label: 'Lightning send',
        outcome: 'pending',
        metadata: { rfqId: 'rfq-1', swapKind: 'lightning_send' },
      },
    ])
  })

  it('groups a claimed receive on the LOCKUP’s txid, not on its claim', async () => {
    // `arkTxId` SPENT the lockup; `txid` created it, and that is the row.
    const LOCKUP_SCRIPT = '5120ce5e5994'
    const LOCKUP_FUNDING = '3e722476'
    const CLAIM = '365b1e00'
    const resolver = swapRecordResolver(
      async () => [
        corridorRecord({
          kind: 'lightning_receive',
          state: 'settled',
          fundingTxid: undefined,
          lockupPkScript: LOCKUP_SCRIPT,
          lockupSpendTxids: [CLAIM],
          profile: { claimTxid: CLAIM },
        }),
      ],
      async (script) => (script === LOCKUP_SCRIPT ? [{ txid: LOCKUP_FUNDING, arkTxId: CLAIM }] : []),
    )
    await resolver.prepare?.()

    expect(resolver.resolve(arkTx(LOCKUP_FUNDING))?.[0]).toMatchObject({
      groupId: 'swap:rfq-1',
      label: 'Lightning receive',
      metadata: { swapKind: 'lightning_receive' },
    })
  })

  it.each([
    ['pending', false],
    ['settled', true],
  ] as const)('is quiet about an empty lockup on a %s swap: loud=%s', async (state, loud) => {
    // A receive's lockup exists from the moment it is derived and holds nothing
    // until the sender pays, so an error here would fire on every history load
    // during a live receive — which is how the real one gets ignored.
    consoleError.mockClear()
    const resolver = swapRecordResolver(
      async () => [
        corridorRecord({ kind: 'lightning_receive', state, fundingTxid: undefined, lockupPkScript: '5120aa' }),
      ],
      async () => [],
    )
    await resolver.prepare?.()

    expect(consoleError).toHaveBeenCalledTimes(loud ? 1 : 0)
  })

  it('reads no lockup for a leg that funded one itself', async () => {
    const reads: string[] = []
    const resolver = swapRecordResolver(
      async () => [corridorRecord({ fundingTxid: 'funding-txid' })],
      async (script) => (reads.push(script), []),
    )
    await resolver.prepare?.()

    expect(reads).toEqual([])
  })

  it('labels the claimed receive end to end, resolver through row', async () => {
    const resolver = swapRecordResolver(async () => [
      corridorRecord({
        kind: 'lightning_receive',
        state: 'settled',
        fundingTxid: undefined,
        profile: { claimTxid: 'claim-txid' },
      }),
    ])
    await resolver.prepare?.()
    const intent = resolver.resolve(arkTx('claim-txid'))?.[0]

    const claim = arkTx('claim-txid', { amount: 2_006, createdAt: 7_000 })
    const [row] = activitiesToTxs(
      [{ ...activity('swap:rfq-1', [claim], intent as Activity['intent']), amount: 2_006 }],
      empty,
    )

    expect(row.type).toBe('received')
    expect(lnSwapLabel(row, t)).toBe('Lightning receive')
  })

  it('carries a corridor spend into the same group, so a refund is not a stray row', async () => {
    const resolver = swapRecordResolver(async () => [corridorRecord({ state: 'refunded', refundTxid: 'refund-txid' })])
    await resolver.prepare?.()

    expect(resolver.resolve(arkTx('refund-txid'))?.[0].groupId).toBe('swap:rfq-1')
    expect(resolver.resolve(arkTx('refund-txid'))?.[0].outcome).toBe('refunded')
  })

  it('re-reads the store on every prepare, so records written after the first load still group', async () => {
    let records: SwapRecord[] = []
    const resolver = swapRecordResolver(async () => records)

    await resolver.prepare?.()
    expect(resolver.resolve(arkTx('funding-txid'))).toBeUndefined()

    records = [offerRecord()]
    await resolver.prepare?.()
    expect(resolver.resolve(arkTx('funding-txid'))?.[0].groupId).toBe('swap:swap-1')
  })
})

describe('end to end through the SDK grouping', () => {
  // buildActivities is not exported, but the wallet method that calls it with
  // the registered resolvers is
  const activityHistoryOf = async (txs: ArkTransaction[], swaps: WalletAssetSwap[]) => {
    const registry = createDefaultActivityRegistry()
    // The v1 rows this fixture describes reach the resolver as v2 offer
    // records: the two carry the same three txids, and the grouping is what is
    // under test rather than the record shape.
    registry.use(
      swapRecordResolver(async () =>
        swaps.map((swap) =>
          offerRecord({ id: swap.id, fundingTxid: swap.fundingTxid, spentTxid: swap.spentTxid, status: swap.status }),
        ),
      ),
    )
    const wallet = {
      activity: registry,
      getTransactionHistory: async () => txs,
      getActivityHistory: ServiceWorkerWallet.prototype.getActivityHistory,
    }
    return await wallet.getActivityHistory()
  }

  const MINT_TXID = 'ab'.repeat(32)

  it('collapses only the swap couple, and grafts metadata onto the rows it kept', async () => {
    const fulfilled = swap({ status: 'fulfilled', spentTxid: 'fill-txid', createdAt: 4_000 })
    const sent = (arkTxid: string, createdAt: number, over: Partial<ArkTransaction> = {}) =>
      arkTx(arkTxid, { type: 'SENT' as ArkTransaction['type'], settled: false, createdAt, ...over })
    const history: ArkTransaction[] = [
      sent('funding-txid', 4_000),
      arkTx('fill-txid', { createdAt: 5_000, assets: [{ assetId: fulfilled.toAsset, amount: BigInt(54_321) }] }),
      // an asset id encodes its genesis txid, which is what arms assetMintResolver
      sent(MINT_TXID, 6_000, { assets: [{ assetId: `${MINT_TXID}0000`, amount: BigInt(10) }] }),
      arkTx('plain-received', { createdAt: 7_000 }),
      {
        ...arkTx('', { createdAt: 8_000 }),
        key: { arkTxid: '', boardingTxid: 'boarding-txid', commitmentTxid: '' },
      } as ArkTransaction,
    ]
    saveTransactionActivityMetadata(MINT_TXID, { assetAction: 'issued', destination: 'tark1dest', networkFee: 42 })

    const txs = activitiesToTxs(await activityHistoryOf(history, [fulfilled]), {
      swaps: [fulfilled],
      metadata: readAllTransactionActivityMetadata(),
    })

    // boarding and mint are grouped by the SDK built-ins but must stay one row
    // each; only the swap's two members collapse
    expect(txs.map((tx) => [tx.type, tx.historyKey])).toEqual([
      ['received', 'boarding:boarding-txid:boarding-txid'],
      ['received', 'plain-received:plain-received'],
      ['sent', `mint:${MINT_TXID}0000:${MINT_TXID}`],
      ['swap', 'swap:swap-1'],
    ])
    expect(txs[2]).toMatchObject({ assetAction: 'issued', destination: 'tark1dest', networkFee: 42 })
    expect(txs[3]).toMatchObject({ assetSwap: { toAmount: BigInt(54_321), status: 'completed' } })
  })
})

describe('lightning send activities', () => {
  const RFQ_ID = 'a'.repeat(64)

  const lnIntent = (outcome: string): Activity['intent'] => ({
    kind: 'swap',
    label: 'Lightning send',
    outcome,
    metadata: { rfqId: RFQ_ID, swapKind: 'lightning_send' },
  })

  const funding = arkTx('funding-txid', {
    type: 'SENT' as ArkTransaction['type'],
    amount: 1_030,
    settled: false,
    createdAt: 4_000,
  })
  const refund = arkTx('refund-txid', { amount: 1_000, createdAt: 5_000 })

  it('shows a refunded send as one row costing only its fees', () => {
    const [row, ...rest] = activitiesToTxs(
      // -1030 out, +1000 back: what the swap actually cost
      [{ ...activity(`swap:${RFQ_ID}`, [funding, refund], lnIntent('refunded')), amount: -30 }],
      empty,
    )

    expect(rest).toEqual([])
    expect(row).toMatchObject({
      amount: 30,
      type: 'sent',
      historyKey: `swap:${RFQ_ID}`,
      lnSwap: { label: 'Lightning send', outcome: 'refunded' },
    })
    // the receipt screen resolves the covenant's spender off this txid, so the
    // grouped row has to keep the funding leg's identity
    expect(row.redeemTxid).toBe('funding-txid')
  })

  it('shows a send still in flight at its full amount', () => {
    const [row] = activitiesToTxs(
      [{ ...activity(`swap:${RFQ_ID}`, [funding], lnIntent('pending')), amount: -1_030 }],
      empty,
    )

    expect(row).toMatchObject({ amount: 1_030, type: 'sent', lnSwap: { outcome: 'pending' } })
    expect(row.lnurl).toBeUndefined()
  })

  const lnurlSendIntent: Activity['intent'] = { kind: 'lnurl-send', label: '→ alice@pay.example' }

  it('shows an LNURL send over Lightning once, as the swap it funded', () => {
    const rows = activitiesToTxs(
      [
        { ...activity(`swap:${RFQ_ID}`, [funding], lnIntent('pending')), amount: -1_030 },
        { ...activity('sent:funding-txid', [funding], lnurlSendIntent), amount: -1_030 },
      ],
      empty,
    )

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ historyKey: `swap:${RFQ_ID}`, lnSwap: { label: 'Lightning send' } })
    expect(rows[0].lnurl).toBeUndefined()
  })

  it('still shows an LNURL send no other group covers', () => {
    const paid = arkTx('ark-txid', { type: 'SENT' as ArkTransaction['type'], amount: 2_100 })
    const rows = activitiesToTxs([activity('sent:ark-txid', [paid], lnurlSendIntent)], empty)

    expect(rows).toEqual([expect.objectContaining({ redeemTxid: 'ark-txid', type: 'sent' })])
  })

  it('grafts the local metadata the funding leg carries', () => {
    saveTransactionActivityMetadata('funding-txid', { destination: 'lnbc10u1p...', networkFee: 30 })

    const [row] = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [funding], lnIntent('pending')), amount: -1_030 }], {
      ...empty,
      metadata: readAllTransactionActivityMetadata(),
    })

    expect(row).toMatchObject({ destination: 'lnbc10u1p...', networkFee: 30 })
  })

  const view = (over: Partial<LnSendView> = {}): LnSendView => ({
    rfqId: RFQ_ID,
    fundingTxid: 'funding-txid',
    kind: 'lightning_send',
    state: 'pending',
    amount: 1_030,
    createdAt: 4_000,
    ...over,
  })

  it('shows a send in flight from its record, before any tx of it reaches history', () => {
    // The funding tx pays a covenant this wallet registered, so Arkade counts
    // the lockup as change and reports no movement at all. Nothing appears
    // until the solver spends the lockup — which is the wait the payer cannot
    // see and cannot control.
    const [row, ...rest] = activitiesToTxs([], { ...empty, lnSends: [view()] })

    expect(rest).toEqual([])
    expect(row).toMatchObject({
      amount: 1_030,
      type: 'sent',
      createdAt: 4_000,
      redeemTxid: 'funding-txid',
      settled: true,
      historyKey: `swap:${RFQ_ID}`,
      lnSwap: { label: 'Lightning send', outcome: 'pending', fundingTxid: 'funding-txid' },
    })
    expect(lnSwapLabel(row, t)).toBe('Lightning send pending')
  })

  it('shows an on-chain send in flight too — the corridor that needed it most', () => {
    // Same invisibility, and the corridor a payer actually leaves during.
    const [row, ...rest] = activitiesToTxs([], { ...empty, lnSends: [view({ kind: 'onchain_send' })] })

    expect(rest).toEqual([])
    expect(row).toMatchObject({
      type: 'sent',
      redeemTxid: 'funding-txid',
      historyKey: `swap:${RFQ_ID}`,
      lnSwap: { label: 'Onchain send', outcome: 'pending', fundingTxid: 'funding-txid' },
    })
    expect(lnSwapLabel(row, t)).toBe('Onchain send pending')
  })

  it('gives that row the invoice and fee saved against the funding tx', () => {
    saveTransactionActivityMetadata('funding-txid', { destination: 'lnbc10u1p...', networkFee: 30 })

    const [row] = activitiesToTxs([], {
      ...empty,
      lnSends: [view()],
      metadata: readAllTransactionActivityMetadata(),
    })

    expect(row).toMatchObject({ destination: 'lnbc10u1p...', networkFee: 30 })
  })

  it('grafts the metadata under the txid the wallet funded, not the group’s sent member', () => {
    // The live defect: the surviving member is the lockup SPEND, not the funding.
    saveTransactionActivityMetadata('funding-txid', { destination: 'lnbc10u1p...', networkFee: 54 })
    const spend = arkTx('lockup-spend-txid', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 1_054,
      createdAt: 6_000,
    })

    const [row] = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [spend], lnIntent('pending')), amount: -1_054 }], {
      ...empty,
      lnSends: [view()],
      metadata: readAllTransactionActivityMetadata(),
    })

    expect(row).toMatchObject({ destination: 'lnbc10u1p...', networkFee: 54 })
    expect(row.lnSwap?.fundingTxid).toBe('funding-txid')
  })

  it('routes an on-chain send group through the same builder', () => {
    saveTransactionActivityMetadata('funding-txid', { destination: 'tb1qmt3ue2s', networkFee: 862 })
    const spend = arkTx('lockup-spend-txid', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 22_862,
      createdAt: 6_000,
    })
    const intent = {
      kind: 'swap',
      label: 'Onchain send',
      outcome: 'pending',
      metadata: { rfqId: RFQ_ID, swapKind: 'onchain_send' },
    } as Activity['intent']

    const [row, ...rest] = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [spend], intent), amount: -22_862 }], {
      ...empty,
      lnSends: [view({ kind: 'onchain_send' })],
      metadata: readAllTransactionActivityMetadata(),
    })

    expect(rest).toEqual([])
    expect(row).toMatchObject({ destination: 'tb1qmt3ue2s', networkFee: 862, lnSwap: { label: 'Onchain send' } })
  })

  it('carries the record facts history cannot know onto the row', () => {
    const [row] = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [funding], lnIntent('pending')), amount: -1_054 }], {
      ...empty,
      lnSends: [
        view({
          corridor: 'bitcoin',
          takeAmount: 22_152,
          feeAmount: 710,
          solver: 'ln-solver-mutinynet',
          claimTxid: 'l1-claim-txid',
        }),
      ],
    })

    expect(row.lnSwap).toMatchObject({
      corridor: 'bitcoin',
      takeAmount: 22_152,
      feeAmount: 710,
      solver: 'ln-solver-mutinynet',
      claimTxid: 'l1-claim-txid',
    })
  })

  it('keeps naming a refunded send, whose refund tx history reports no better', () => {
    // A refund returns the money through a tx that nets to zero the same way
    // the funding did. Dropping the record's row on a terminal state would make
    // the payment vanish from the list at the moment it came back.
    const [row] = activitiesToTxs([], {
      ...empty,
      lnSends: [view({ state: 'refunded', spendTxid: 'refund-txid' })],
    })

    expect(row.lnSwap).toMatchObject({ outcome: 'refunded', spendTxid: 'refund-txid' })
    expect(lnSwapLabel(row, t)).toBe('Lightning send refunded')
  })

  it('yields to the group once one exists, under the same key', () => {
    // The lockup spend is a tx of ours, so the group finally forms — and the
    // real row replaces the record's rather than doubling it.
    const rows = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [funding], lnIntent('pending')), amount: -1_030 }], {
      ...empty,
      lnSends: [view()],
    })

    expect(rows).toHaveLength(1)
    expect(rows[0].historyKey).toBe(`swap:${RFQ_ID}`)
  })
})

describe('lightning receive activities', () => {
  const RFQ_ID = 'c'.repeat(64)

  const recvIntent = (outcome: string): Activity['intent'] => ({
    kind: 'swap',
    label: 'Lightning receive',
    outcome,
    metadata: { rfqId: RFQ_ID, swapKind: 'lightning_receive' },
  })

  // The only transaction of ours on this leg: the SOLVER funds the lockup, we
  // claim it. There is no funding member to anchor on.
  const claim = arkTx('claim-txid', { amount: 10_000, createdAt: 7_000 })

  it('shows a settled receive as one labelled row, not a bare incoming tx', () => {
    const [row, ...rest] = activitiesToTxs(
      [{ ...activity(`swap:${RFQ_ID}`, [claim], recvIntent('settled')), amount: 10_000 }],
      empty,
    )

    expect(rest).toEqual([])
    expect(row).toMatchObject({
      amount: 10_000,
      type: 'received',
      historyKey: `swap:${RFQ_ID}`,
      lnSwap: { label: 'Lightning receive', outcome: 'settled' },
    })
  })

  it('carries no fundingTxid, so it cannot open the send leg’s receipt', () => {
    const [row] = activitiesToTxs(
      [{ ...activity(`swap:${RFQ_ID}`, [claim], recvIntent('settled')), amount: 10_000 }],
      empty,
    )

    // `useCorridorSendReceipt` keys off exactly this field and returns undefined
    // without it — which is what keeps a receive out of a receipt built for a
    // send.
    expect(row.lnSwap?.fundingTxid).toBeUndefined()
  })

  it('renders a lost receive as lost, never as refunded', () => {
    // The resolver emits `lost` for a `lightning_receive` that ended
    // `refunded`, because on this leg the lockup going back means the payment
    // never arrived. Reachable in history only for a receive that got SOME of
    // its money — one that got none contributes no tx of ours, so it forms no
    // group at all.
    const [row] = activitiesToTxs(
      [{ ...activity(`swap:${RFQ_ID}`, [claim], recvIntent('lost')), amount: 4_000 }],
      empty,
    )

    expect(row.lnSwap?.outcome).toBe('lost')
    expect(lnSwapLabel(row, t)).toBe('Lightning receive lost')
  })

  it('falls back to plain member rows rather than dropping a group it cannot anchor', () => {
    // No RECEIVED member means the record named a txid this history does not
    // have. Whatever IS here is still the user's money moving, so it is emitted
    // rather than swallowed — the same rule the send builder follows.
    const stray = arkTx('stray-txid', { type: 'SENT' as ArkTransaction['type'], amount: 500, createdAt: 8_000 })

    const rows = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [stray], recvIntent('lost')), amount: -500 }], empty)

    expect(rows.map((tx) => tx.historyKey)).toEqual([`swap:${RFQ_ID}:stray-txid`])
    expect(rows[0].lnSwap).toBeUndefined()
  })

  // A receive that never arrived at all contributes no transaction of ours, so
  // it forms no activity and reaches this function not at all. That absence is
  // upstream of the row builder and cannot be asserted here.
})

describe('unilateral exits', () => {
  const exit = (over: Partial<ExitRecord> = {}): ExitRecord => ({
    txid: 'exit-txid',
    vout: 0,
    value: 5_000,
    exitedAt: 1_700_090_000,
    ...over,
  })

  it('synthesises one row per exited coin, keyed on the outpoint', () => {
    const rows = activitiesToTxs([], { ...empty, exits: [exit({ vout: 0 }), exit({ vout: 1 })] })

    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.historyKey).sort()).toEqual(['exit:exit-txid:0', 'exit:exit-txid:1'])
    expect(rows.every((row) => row.type === 'exit' && row.settled && !row.preconfirmed)).toBe(true)
    expect(rows.map((row) => row.amount)).toEqual([5_000, 5_000])
  })

  it('dates the row by the exit, not by the receive that created the coin', () => {
    const receive = activity('a', [arkTx('receive-txid')])

    const rows = activitiesToTxs([receive], { ...empty, exits: [exit()] })
    const exitRow = rows.find((row) => row.type === 'exit')

    // the receive is at 1_700_000_000; sorted by the coin's own createdAt the
    // exit would tie with it instead of leading the list
    expect(exitRow?.createdAt).toBe(1_700_090_000)
    expect(rows[0]).toBe(exitRow)
  })

  it('leaves the original receive standing — the money arrived and then left', () => {
    const receive = activity('a', [arkTx('receive-txid')])

    const rows = activitiesToTxs([receive], { ...empty, exits: [exit({ txid: 'receive-txid' })] })

    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.type).sort()).toEqual(['exit', 'received'])
  })

  it('does not wear the receive metadata it shares a txid with', () => {
    saveTransactionActivityMetadata('receive-txid', { destination: 'someone', networkFee: 42 })

    const [row] = activitiesToTxs([], {
      ...empty,
      metadata: readAllTransactionActivityMetadata(),
      exits: [exit({ txid: 'receive-txid' })],
    })

    expect(row.destination).toBeUndefined()
    expect(row.networkFee).toBe(0)
  })

  it('links to the exit transaction', () => {
    const [row] = activitiesToTxs([], { ...empty, exits: [exit()] })

    expect(row.redeemTxid).toBe('exit-txid')
    expect(row.boardingTxid).toBe('')
  })
})

// Unlike the hand-built intents above, these drive the REAL package resolvers
// through the SDK's own grouping, so a package change to the intent shape or
// `railOf` breaks here too.
describe('lnurl resolvers, driven end to end from the installed package', () => {
  const namedReceive = (): StoredPayment => ({
    key: 'https://lnurl.example|payment-hash-1',
    baseUrl: 'https://lnurl.example',
    domain: 'lnurl.example',
    lightningAddress: 'alice@lnurl.example',
    handle: 'alice',
    identifier: 'payment-hash-1',
    kind: 'bolt11',
    settled: true,
    amountMsat: 3_000_000,
    createdAt: 1_000,
    settledAt: 1_500,
    swapId: null,
    paymentReference: null,
    payoutReference: 'claim-txid-named',
    preimage: 'ff'.repeat(32),
    paymentOption: null,
    covenantScript: null,
  })

  const namelessReceive = (): StoredPayment => ({
    ...namedReceive(),
    key: 'https://lnurl.example|session-id-1',
    lightningAddress: null,
    handle: 'session-id-1',
    identifier: 'session-id-1',
    kind: 'destination',
    paymentOption: 'arkade',
    payoutReference: 'claim-txid-nameless',
  })

  const sentPayment = (): SentPayment => ({
    txid: 'send-txid',
    target: 'bob@pay.example',
    railId: 'lnurl-arkade',
    amountSat: 2_000,
    feeSat: 0,
    createdAt: 2_000,
  })

  const activityHistoryOf = async (txs: ArkTransaction[], payments: StoredPayment[], sends: SentPayment[]) => {
    const registry = createDefaultActivityRegistry()
    registry.use(lnurlActivityResolver(() => payments))
    registry.use(sentActivityResolver(() => sends))
    const wallet = {
      activity: registry,
      getTransactionHistory: async () => txs,
      getActivityHistory: ServiceWorkerWallet.prototype.getActivityHistory,
    }
    return await wallet.getActivityHistory()
  }

  it('carries a named receive onto the row and its rendered label', async () => {
    const claim = arkTx('claim-txid-named', { amount: 3_000, createdAt: 1_500 })
    const [row] = activitiesToTxs(await activityHistoryOf([claim], [namedReceive()], []), empty)

    expect(row.lnurl).toEqual({ address: 'alice@lnurl.example', rail: 'lightning' })
    expect(lnurlLabel(row, t)).toBe('Received at alice@lnurl.example')
  })

  it('carries a nameless receive by its rail alone', async () => {
    const claim = arkTx('claim-txid-nameless', { amount: 1_500, createdAt: 1_500 })
    const [row] = activitiesToTxs(await activityHistoryOf([claim], [namelessReceive()], []), empty)

    expect(row.lnurl).toEqual({ address: undefined, rail: 'arkade' })
    expect(lnurlLabel(row, t)).toBe('Received via arkade')
  })

  it('carries a real send onto the row and its rendered label', async () => {
    const paid = arkTx('send-txid', { type: 'SENT' as ArkTransaction['type'], amount: 2_000, createdAt: 2_000 })
    const [row] = activitiesToTxs(await activityHistoryOf([paid], [], [sentPayment()]), empty)

    expect(row.lnurl).toEqual({ address: 'bob@pay.example', rail: 'lnurl-arkade' })
    expect(lnurlLabel(row, t)).toBe('Sent to bob@pay.example')
  })
})

describe('verified Taxi history', () => {
  const delivery = {
    network: 'regtest',
    taxiUrl: 'http://localhost:3001',
    transferId: 'delivery',
    role: 'receiver',
    state: 'recycled',
    mode: 'recycle',
    units: '1000',
    assetId: 'fa'.repeat(34),
    claimTxid: 'claim',
    createdAt: 1700000000,
    updatedAt: 1700000001,
  } satisfies TaxiActivity

  it('shows verified own claim gains as received and preserves unrelated sends', () => {
    const gain = arkTx('claim', {
      type: TxType.TxSent,
      amount: 0,
      assets: [{ assetId: delivery.assetId, amount: 1000n }],
    })
    const unrelated = arkTx('other', {
      type: TxType.TxSent,
      amount: 0,
      assets: [{ assetId: 'ab'.repeat(34), amount: 5n }],
    })
    const rows = activitiesToTxs([activity('claim', [gain]), activity('other', [unrelated])], {
      ...empty,
      taxi: [delivery],
    })
    expect(rows.find((row) => row.redeemTxid === 'claim')).toMatchObject({ type: 'received', taxi: delivery })
    expect(rows.find((row) => row.redeemTxid === 'other')).toMatchObject({ type: 'sent' })
    expect(rows).toHaveLength(2)
  })

  it('shows a free Taxi send as a send, not a burn', () => {
    const payment = {
      ...delivery,
      transferId: 'payment',
      role: 'sender',
      state: 'locked',
      claimTxid: undefined,
      lockupTxid: 'lockup',
    } satisfies TaxiActivity
    const lockup = arkTx('lockup', {
      type: TxType.TxSent,
      amount: 0,
      assets: [{ assetId: payment.assetId, amount: -1000n }],
    })
    const [row] = activitiesToTxs([activity('lockup', [lockup])], { ...empty, taxi: [payment] })
    expect(row).toMatchObject({ type: 'sent', taxi: payment })
    expect(isBurn(row)).toBe(false)
    const [unseen] = activitiesToTxs([], { ...empty, taxi: [payment] })
    expect(unseen).toMatchObject({ type: 'sent', taxi: payment })
    expect(isBurn(unseen)).toBe(false)
  })

  it('folds the release that pays a held send back into the send, never a row of its own', () => {
    const release = 'ee'.repeat(32)
    const payment = {
      ...delivery,
      transferId: 'payment',
      role: 'sender',
      state: 'recovered',
      claimTxid: undefined,
      lockupTxid: 'lockup',
      releaseTxid: release,
    } satisfies TaxiActivity
    const lockup = arkTx('lockup', {
      type: TxType.TxSent,
      amount: 0,
      assets: [{ assetId: payment.assetId, amount: -1000n }],
    })
    const payout = arkTx(release, {
      type: TxType.TxSent,
      amount: 0,
      assets: [{ assetId: payment.assetId, amount: 1000n }],
    })
    const rows = activitiesToTxs([activity('lockup', [lockup]), activity(release, [payout])], {
      ...empty,
      taxi: [payment],
    })
    expect(rows).toEqual([expect.objectContaining({ type: 'sent', redeemTxid: 'lockup', taxi: payment })])
    expect(isBurn(rows[0])).toBe(false)
    expect(activitiesToTxs([activity(release, [payout])], { ...empty, taxi: [payment] })).toEqual([
      expect.objectContaining({ type: 'sent', taxi: payment, redeemTxid: '' }),
    ])
  })

  it('drops only the rows of the transaction a record names as its release', () => {
    const release = 'cc'.repeat(32)
    const payment = {
      ...delivery,
      transferId: 'payment',
      role: 'sender',
      state: 'recovered',
      claimTxid: undefined,
      lockupTxid: 'lockup',
      releaseTxid: release,
    } satisfies TaxiActivity
    const batch = { ...arkTx('', { amount: 5000 }), key: { arkTxid: '', boardingTxid: '', commitmentTxid: release } }
    expect(activitiesToTxs([activity('batch', [batch])], { ...empty, taxi: [payment] })).toContainEqual(
      expect.objectContaining({ roundTxid: release, amount: 5000 }),
    )
    const payoutExit = { txid: release, vout: 1, value: 1_200, exitedAt: 1_700_090_000 }
    expect(activitiesToTxs([], { ...empty, taxi: [payment], exits: [payoutExit] })).toContainEqual(
      expect.objectContaining({ type: 'exit', redeemTxid: release, amount: 1_200 }),
    )
  })

  it('shows a payout no record explains as received, never as a send', () => {
    const release = 'ee'.repeat(32)
    const payout = arkTx(release, { type: TxType.TxSent, amount: -100 })
    expect(activitiesToTxs([activity(release, [payout])], empty)).toEqual([
      expect.objectContaining({ type: 'received', amount: 100, redeemTxid: release }),
    ])
    const sale = arkTx('sale', { type: TxType.TxSent, amount: -1670, assets: [{ assetId: 'aa', amount: -50n }] })
    expect(activitiesToTxs([activity('sale', [sale])], empty)).toEqual([expect.objectContaining({ type: 'sent' })])
  })

  it('retains a pending delivery whose transaction has not reached history', () => {
    const pending = { ...delivery, state: 'locked' as const, claimTxid: undefined }
    expect(activitiesToTxs([], { ...empty, taxi: [pending] })).toEqual([
      expect.objectContaining({ type: 'received', taxi: pending, historyKey: 'taxi:receiver:localhost:3001:delivery' }),
    ])
  })
})

it('keeps an externally delivered native offer in history without claiming receiver settlement', () => {
  const payment = swap({
    status: 'fulfilled',
    quote: { payee: 'human-payee' },
    assetPayment: {
      receiveAddress: 'taxi-covenant',
      validUntil: 1700000010,
      carrier: {
        mode: 'recycle_receiver',
        physicalSats: '331',
        loanSats: '331',
        receiptSats: '0',
        serviceFareSats: '0',
        pricedSats: '0',
        expiresAt: 1700000040,
        quoteId: 'quote',
        taxiUrl: 'https://taxi.example',
        taxiKey: 'ab'.repeat(32),
      },
    },
  })
  const rows = activitiesToTxs([], { ...empty, swaps: [payment] })
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ type: 'swap', destination: 'human-payee', assetPayment: payment.assetPayment })
  expect(rows[0]).not.toHaveProperty('taxi')
  expect(rows[0]).not.toHaveProperty('carrier')
})
