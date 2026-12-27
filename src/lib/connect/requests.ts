import { ConnectError, verifySignature, type Approval, type NotSent, type WalletOptions } from '@arkade-os/connect'
import { ArkAddress, toXOnlySignerHex, type ServiceWorkerWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import type { OperatorInfo } from '../../providers/operator'
import { contactDisplayNameForAddress } from '../contacts'
import { Indexer } from '../indexer'
import { saveTransactionActivityMetadata } from '../storage'
import {
  checkPayment,
  earlierPayment,
  knownPayment,
  planPayment,
  refusePayment,
  savePayment,
  sendPayment,
  type PaymentPlan,
} from './payments'
import { isOpen, type ConnectStore } from './store'
import type { AppConnection, AppPayment, AppRequest, PaymentRequest, RequestPhase } from './types'

export type WalletState = {
  wallet: Pick<ServiceWorkerWallet, 'identity' | 'send' | 'getSpendableVtxos' | 'getBalance'>
  operator: OperatorInfo
  pubkey: string
  ready: boolean
  reload: () => Promise<void>
}

export const publicApp = (app: AppConnection): AppConnection => ({
  ...app,
  secret: undefined,
  binding: { ...app.binding, link: '' },
})

const refusal = ({ refusal = 'PAYMENT_FAILED' }: AppPayment) => new ConnectError(refusal, 'Payment not sent')
const rateLimited = () => new ConnectError('RATE_LIMITED', 'Please try again later')

function recipient(address: string, app: AppConnection, payments: AppPayment[]): PaymentRequest['recipient'] {
  if (address === app.binding.payoutAddress) return { is: 'own' }
  const name = contactDisplayNameForAddress(address)
  if (name) return { is: 'contact', name }
  if (payments.some((p) => p.state === 'sent' && p.address === address)) return { is: 'paid-before' }
  return { is: 'new' }
}

async function preparePayment(state: WalletState, amount: number) {
  const { wallet, operator, ready } = state
  const min = Number(import.meta.env.VITE_VTXO_MIN_AMOUNT || operator.vtxoMinAmount)
  const max = Number(import.meta.env.VITE_VTXO_MAX_AMOUNT || operator.vtxoMaxAmount)
  let available = 0
  let problem: PaymentRequest['problem']
  let plan: PaymentPlan | undefined
  try {
    if (!ready) problem = 'operator'
    else if (amount < min || (max >= 0 && amount > max)) problem = 'limit'
    else {
      available = (await wallet.getBalance()).available
      if (available < amount) problem = 'balance'
      else {
        plan = await planPayment(wallet, amount, operator)
        if (!plan) problem = 'limit'
      }
    }
  } catch {
    problem = 'operator'
  }
  return { available, problem, plan }
}

export function createRequests(
  store: ConnectStore,
  current: () => WalletState,
  change: (requests: AppRequest[]) => void,
  mute: (id: string, until: number) => void,
) {
  const asking = new Map<string, { respond: (yes: boolean) => void; cancel: () => void }>()
  const approved = new Map<string, { request: AppRequest; plan?: PaymentPlan }>()
  const recent = new Map<string, number[]>()
  let requests: AppRequest[] = []
  let closed = false

  const update = (next: AppRequest[]) => {
    requests = next
    if (!closed) change(next)
  }
  const phase = (id: string, phase: RequestPhase) =>
    update(requests.map((request) => (request.id === id ? { ...request, phase } : request)))

  function active(id: string) {
    const app = store.read().apps.find((a) => a.id === id)
    if (closed || !app || app.ended || (app.expiresAt && app.expiresAt <= Date.now())) {
      throw new ConnectError('UNAUTHORIZED', 'Connection ended')
    }
    if (app.mutedUntil && app.mutedUntil > Date.now()) throw rateLimited()
    return app
  }

  const record = (payment: AppPayment) => {
    if (closed || !payment.txid || payment.state !== 'sent') return
    try {
      saveTransactionActivityMetadata(payment.txid, { destination: payment.address, networkFee: payment.fee })
    } catch {
      // The payment and its receipt stand even if there is no space left for history.
    }
    void current()
      .reload()
      .catch(() => {})
  }

  async function check(payment: AppPayment) {
    const { operator, ready } = current()
    if (!isOpen(payment) || !ready) return payment
    if (hex.encode(ArkAddress.decode(payment.address).serverPubKey) !== toXOnlySignerHex(operator.signerPubkey))
      return payment
    const checked = await checkPayment(new Indexer(operator).provider, payment, Date.now())
    if (closed) return payment
    const result = savePayment(store, checked)
    record(result)
    return result
  }

  async function approve(id: string, approval: Approval, signal: AbortSignal) {
    const app = publicApp(active(id))
    const { method, expiresAtMs: expiresAt } = approval
    const base = { id: crypto.randomUUID(), app, expiresAt, phase: 'asking' as const }
    let request: AppRequest
    let plan: PaymentPlan | undefined
    if (method === 'ark_pay') {
      const known = knownPayment(store.read().payments, { ...approval.payment, app: id })
      if (known.is === 'changed') throw new ConnectError('RESTRICTED', 'Payment details changed')
      if (known.is === 'same') {
        if (known.payment.state === 'not-sent') {
          const order = { ...approval.payment, app: id, expiresAt }
          await refusePayment(store, order, known.payment.refusal ?? 'PAYMENT_FAILED')
          throw refusal(known.payment)
        }
        return true
      }
    }
    const now = Date.now()
    const attempts = (recent.get(id) ?? []).filter((at) => at > now - 60_000)
    if (attempts.length >= 10) {
      mute(id, now + 60_000)
      throw rateLimited()
    }
    recent.set(id, [...attempts, now])

    if (method === 'ark_pay') {
      const payment = approval.payment
      const prepared = await preparePayment(current(), payment.amount)
      plan = prepared.plan
      const { payments } = store.read()
      request = {
        ...base,
        kind: 'payment',
        address: payment.address,
        amount: payment.amount,
        label: payment.label,
        fee: plan?.fee ?? 0,
        problem: prepared.problem,
        available: prepared.available,
        recipient: recipient(payment.address, app, payments),
        earlier: earlierPayment(payments, { ...payment, app: id }, Date.now()),
      }
    } else if (method === 'ark_sign_message') {
      const { fields, ...message } = approval.message
      const signingName = approval.wallet.prefix!
      request = {
        ...base,
        ...message,
        kind: 'signature',
        signingName,
        sharedWith: store
          .read()
          .apps.filter(
            (it) =>
              it.id !== id &&
              it.signingName &&
              (signingName.startsWith(it.signingName) || it.signingName.startsWith(signingName)),
          )
          .map((it) => it.name),
        fields: fields.map(({ name, value, type, display }) => {
          const format = display?.format ?? (type === 'uint' ? 'int' : 'bytes')
          const own =
            (format === 'key' && value === approval.wallet.key) ||
            (format === 'program' && value === approval.wallet.payoutProgram)
          return { name, value, format, label: display?.label, own }
        }),
      }
    } else throw new ConnectError('RESTRICTED', 'Unavailable method')

    signal.throwIfAborted()
    active(id)
    const yes = await new Promise<boolean>((resolve, reject) => {
      const finish = (decision: boolean | Error) => {
        if (!asking.delete(request.id)) return
        signal.removeEventListener('abort', abort)
        if (decision instanceof Error || Date.now() >= expiresAt) {
          phase(request.id, 'ended')
          reject(decision instanceof Error ? decision : new ConnectError('EXPIRED', 'Request expired'))
        } else {
          const accept = decision && (request.kind !== 'payment' || !!plan)
          phase(request.id, accept ? 'working' : 'ended')
          resolve(accept)
        }
      }
      const abort = () => finish(new ConnectError('EXPIRED', 'Request ended'))
      asking.set(request.id, { respond: finish, cancel: () => finish(rateLimited()) })
      signal.addEventListener('abort', abort, { once: true })
      update([...requests, request])
    })
    if (!yes) {
      if (approval.method === 'ark_pay' && request.kind === 'payment') {
        const code =
          request.problem === 'balance' ? 'INSUFFICIENT_BALANCE' : request.problem ? 'PAYMENT_FAILED' : 'USER_REJECTED'
        const payment = await refusePayment(store, { ...approval.payment, app: id, expiresAt }, code)
        if (payment.state !== 'not-sent') return true
        throw refusal(payment)
      }
      return false
    }
    if (signal.aborted || closed || Date.now() >= expiresAt) {
      phase(request.id, 'not-sent')
      throw new ConnectError('EXPIRED', 'Request ended')
    }
    approved.set(id, { request, plan })
    return true
  }

  const pay =
    (id: string): NonNullable<WalletOptions['pay']> =>
    async (payment, { signal, expiresAtMs }) => {
      const confirmation = approved.get(id)
      approved.delete(id)
      const order = { ...payment, app: id, expiresAt: expiresAtMs }
      const known = knownPayment(store.read().payments, order)
      let result: AppPayment | undefined
      try {
        if (known.is === 'same') result = await check(known.payment)
        else {
          signal.throwIfAborted()
          active(id)
          if (known.is !== 'new' || !confirmation?.plan || confirmation.request.kind !== 'payment')
            throw new Error('Cannot send')
          // A second app may have paid the same order while the review sheet was open.
          const previous = earlierPayment(store.read().payments, order, Date.now())
          const shown = confirmation.request.earlier
          const changed = previous && (previous.id !== shown?.id || previous.app !== shown.app)
          result =
            changed || !current().ready
              ? await refusePayment(store, order, 'PAYMENT_FAILED')
              : await sendPayment(store, current().wallet, order, confirmation.plan, signal)
          record(result)
        }
        if (result.state === 'sent' && result.txid) return result.txid
        if (result.state === 'not-sent') {
          if (!result.refusal) result = await refusePayment(store, order, 'PAYMENT_FAILED')
          if (result.state !== 'not-sent') throw new Error('Payment not confirmed')
          return {
            sent: false,
            code: result.refusal ?? 'PAYMENT_FAILED',
            message: 'Payment not sent',
          } satisfies NotSent
        }
        throw new Error('Payment not confirmed')
      } finally {
        if (confirmation)
          phase(
            confirmation.request.id,
            result?.state === 'sent' ? 'paid' : result?.state === 'not-sent' ? 'not-sent' : 'unknown',
          )
      }
    }

  const sign =
    (id: string): NonNullable<WalletOptions['signer']['signMessage']> =>
    async (digest, type, options) => {
      const request = approved.get(id)?.request
      approved.delete(id)
      if (request?.kind !== 'signature' || request.digest !== hex.encode(digest)) throw new Error('Cannot sign')
      try {
        options?.signal.throwIfAborted()
        active(id)
        const signature = await current().wallet.identity.signMessage(digest, type)
        if (!verifySignature(request.app.binding.key, request.digest, hex.encode(signature)))
          throw new Error('Invalid signature')
        phase(request.id, 'signed')
        return signature
      } catch (error) {
        phase(request.id, 'not-sent')
        throw error
      }
    }

  return {
    approve,
    pay,
    sign,
    check,
    answer: (id: string, yes: boolean) => asking.get(id)?.respond(yes),
    dismiss: (id: string) =>
      update(requests.filter((r) => r.id !== id || r.phase === 'working' || r.phase === 'asking')),
    cancel(id: string) {
      for (const r of requests) if (r.app.id === id) asking.get(r.id)?.cancel()
      const approval = approved.get(id)
      if (approval) {
        approved.delete(id)
        phase(approval.request.id, 'not-sent')
      }
    },
    close() {
      closed = true
      for (const item of asking.values()) item.cancel()
      approved.clear()
    },
  }
}
