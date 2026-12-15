import { ArkadeCash, type ArkadeCashRecord } from '@arkade-os/sdk'
import { translate } from './i18n'
import { getActiveLanguage } from './language'

const t = (key: string, params?: Record<string, string | number>): string => translate(getActiveLanguage(), key, params)

export interface CashRecord extends ArkadeCashRecord {
  amount: number
  token?: string
  status?: string
  updatedAt: number
}

export interface CashRecordStore {
  load(): Promise<CashRecord[]>
  save(records: CashRecord[]): Promise<void>
  clear(): Promise<void>
}

export const parseCashToken = (value: string): string => {
  const token = value.trim().replace(/^web\+arkade:\/\//i, '')
  if (!token) throw new Error(t('cash.errors.notArkadeCashToken'))
  return ArkadeCash.fromString(token).toString()
}

export const mergeCash = (left: CashRecord[], right: CashRecord[]) => {
  const map = new Map<string, CashRecord>()
  for (const record of [...left, ...right]) {
    const old = map.get(record.id)
    const stamp = record.updatedAt ?? record.createdAt
    const oldStamp = old?.updatedAt ?? old?.createdAt ?? 0
    if (old && oldStamp > stamp) continue
    const { token: nextToken, ...publicRecord } = record
    map.set(record.id, {
      ...old,
      ...publicRecord,
      token: 'token' in record ? nextToken : old?.token,
      claims: record.claims,
      issues: record.issues,
      updatedAt: Math.max(record.updatedAt, old?.updatedAt ?? 0),
    })
  }
  return [...map.values()].sort((a, b) => b.createdAt - a.createdAt)
}

export const cashStatusLabel = (status: string | undefined, action: 'issued' | 'claimed') => {
  if (status === 'available') return action === 'issued' ? t('cash.unclaimed') : t('cash.available')
  if (status === 'recovering') return t('cash.recovering')
  if (status === 'unissued') return t('cash.checkingFunding')
  if (status === 'claimed') return t('cash.claimed')
  if (status === 'sweep-pending') return t('cash.claimSettling')
  if (status === 'expired') return t('cash.expired')
  if (status === 'exitable') return t('cash.unclaimed')
  if (status === 'exited') return t('cash.exited')
  return t('cash.checkingStatus')
}
