import type { Activity, ArkadeCashRequest, ArkadeCashResponse, ArkadeCashTx } from '@arkade-os/sdk'
import { parseCashToken, type CashRecord } from './arkadeCashTransfer'
import { translate } from './i18n'
import { getActiveLanguage } from './language'

const t = (key: string, params?: Record<string, string | number>): string => translate(getActiveLanguage(), key, params)

export type CashWallet = {
  arkadeCash(request: ArkadeCashRequest): Promise<ArkadeCashResponse | undefined>
}

const request = async <T extends ArkadeCashRequest>(wallet: CashWallet, req: T) => {
  const response = await wallet.arkadeCash(req)
  if (!response) throw new Error(t('cash.notSupported'))
  if (response.action !== req.action) throw new Error(t('cash.unexpectedVoucherResponse'))
  return response as Extract<ArkadeCashResponse, { action: T['action'] }>
}

// Union voucher transactions by txid; the first sighting of a txid wins.
const unionTxs = (...lists: ArkadeCashTx[][]): ArkadeCashTx[] => {
  const byTxid = new Map<string, ArkadeCashTx>()
  for (const tx of lists.flat()) if (!byTxid.has(tx.txid)) byTxid.set(tx.txid, tx)
  return [...byTxid.values()]
}

export const decodeCashInput = (input: string) => {
  const token = parseCashToken(input)
  return { toString: () => token }
}

export const inspect = async (wallet: CashWallet, token: string) => {
  const report = await request(wallet, { action: 'get', token })
  if (report.action !== 'get') throw new Error(t('cash.voucherInspectionFailed'))
  return report
}

export const issue = async (wallet: CashWallet, amount: number) => {
  let token: string
  try {
    const response = await request(wallet, { action: 'create', amount })
    if (response.action !== 'create') throw new Error(t('cash.voucherCreationFailed'))
    token = response.token
  } catch (err) {
    const recoverable = (err as { cash?: string }).cash
    if (!recoverable) throw err
    token = recoverable
  }
  const report = await inspect(wallet, token)
  const record: CashRecord = {
    id: report.cashId,
    action: 'issued',
    amount: report.amount || amount,
    outcome: report.status,
    issues: report.issues,
    claims: report.claims,
    createdAt: Math.floor(Date.now() / 1000),
    updatedAt: Date.now(),
    token,
    status: report.status,
  }
  return record
}

export const claim = async (wallet: CashWallet, token: string, previous?: CashRecord) => {
  const report = await inspect(wallet, token)
  const pendingSweep = previous?.outcome === 'sweep-pending' || previous?.status === 'sweep-pending'
  if (['unissued', 'exited'].includes(report.status) || (report.status === 'claimed' && !pendingSweep)) {
    throw new Error(`Voucher is ${report.status}`)
  }
  const response = await request(wallet, { action: 'claim', token })
  if (response.action !== 'claim') throw new Error(t('cash.voucherClaimFailed'))
  const recovering = response.recovering.amount
  const outcome = recovering > 0 ? 'recovering' : response.swept > 0 ? 'sweep-pending' : 'claimed'
  const record: CashRecord = {
    id: report.cashId,
    action: 'claimed',
    amount: response.swept + recovering,
    outcome,
    issues: report.issues,
    claims: unionTxs(previous?.action === 'claimed' ? previous.claims : [], response.claims ?? []),
    createdAt: previous?.action === 'claimed' ? previous.createdAt : Math.floor(Date.now() / 1000),
    updatedAt: Date.now(),
    status: outcome,
    token,
  }
  return { record, recovering, swept: response.swept, unclaimed: response.unclaimed }
}

export const activities = async (wallet: CashWallet, records: CashRecord[]): Promise<Activity[]> => {
  const publicRecords = records.map(({ token, status, ...record }) => {
    void token
    void status
    return record
  })
  const result = await request(wallet, { action: 'activities', records: publicRecords })
  if (result.action !== 'activities') throw new Error(t('cash.voucherActivityFailed'))
  return result.activities
}

export const refresh = async (wallet: CashWallet, records: CashRecord[]) => {
  return Promise.all(
    records.map(async (record) => {
      if (!record.token) return record
      try {
        const report = await inspect(wallet, record.token)
        const status =
          record.action === 'claimed' && report.status !== 'claimed' ? ('recovering' as const) : report.status
        return {
          ...record,
          outcome: status,
          status,
          updatedAt: record.updatedAt,
          issues: unionTxs(record.issues, report.issues),
          claims: unionTxs(record.claims, report.claims),
          token:
            report.status === 'exited' || (report.status === 'claimed' && record.outcome === 'claimed')
              ? undefined
              : record.token,
        }
      } catch {
        return record
      }
    }),
  )
}
