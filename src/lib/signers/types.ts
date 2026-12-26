import type { NetworkName } from '@arkade-os/sdk'
import { RefundNotLocallyPossibleError } from '@arkade-os/swap/protocol'
import { translate } from '../i18n'
import { getActiveLanguage } from '../language'

const t = (key: string): string => translate(getActiveLanguage(), key)

/**
 * - `tapscript`: an existing leaf, key as it is, sighash DEFAULT or ALL, transaction version 2 and 3
 * - `ownership-proof`: transaction version 2, first input worth nothing, sighash ALL
 * - `ecdsa`: low-S and compact, over a 32-byte digest
 */
export type SignerCapability = 'tapscript' | 'ownership-proof' | 'ecdsa'

const capabilities: readonly SignerCapability[] = ['tapscript', 'ownership-proof', 'ecdsa']

/** One signature by the one key of the wallet. A message has no `source`. */
export type SignatureSlot = {
  needs: SignerCapability
  digest: Uint8Array
  source?: { psbt: number; input: number; leafHash: Uint8Array }
}

export type SigningJob = { slots: readonly SignatureSlot[]; psbts?: readonly Uint8Array[] }

/** `cancelled` and `refused` are never shown. `refused` is work that no user action asked for. */
export type SignerErrorKind =
  | 'cancelled'
  | 'refused'
  | 'absent'
  | 'wrong-signer'
  | 'locked'
  | 'busy'
  | 'unsupported'
  | 'invalid-result'
  | 'failed'

const errorTexts: Record<SignerErrorKind, () => string> = {
  absent: () => t('signer.errorAbsent'),
  busy: () => t('signer.errorBusy'),
  cancelled: () => t('signer.errorCancelled'),
  failed: () => t('signer.errorFailed'),
  'invalid-result': () => t('signer.errorInvalidResult'),
  locked: () => t('signer.errorLocked'),
  refused: () => t('signer.errorRefused'),
  unsupported: () => t('signer.errorUnsupported'),
  'wrong-signer': () => t('signer.errorWrongSigner'),
}

export type SignerErrorDetail = {
  /** With `locked`. 0 is final: the device takes no PIN any more. */
  triesLeft?: number
  /** With `locked`: the device refused the PIN. Otherwise it was missing, or not sent. */
  wrongPin?: boolean
  /** With `wrong-signer`: another device, maybe the backup. It got nothing yet, the user may accept it. */
  canAccept?: boolean
  cause?: unknown
}

/**
 * `message` is always a sentence for the user. It has this base class because the swap manager ends a late refund
 * for good after any other error.
 */
export class SignerError extends RefundNotLocallyPossibleError {
  constructor(
    readonly kind: SignerErrorKind,
    message?: string,
    readonly detail: SignerErrorDetail = {},
  ) {
    super('unsignable-wallet', message ?? errorTexts[kind](), { cause: detail.cause })
  }
}

/** The SDK wraps errors. */
export function signerErrorOf(error: unknown): SignerError | undefined {
  let current = error
  for (let depth = 0; current instanceof Error && depth < 10; depth++) {
    if (current instanceof SignerError) return current
    current = current.cause
  }
}

/**
 * `approval: 'job'` needs a person for each job, as with a card that is held to a phone. `enabled: false` means
 * switched off, for example NFC.
 */
export type SignerTransport = { id: 'nfc' | 'smartcard'; approval: 'session' | 'job'; enabled: boolean }

export type PinRule = { min: number; max: number; digits: boolean }

export type SignerRecordV1 = {
  version: 1
  driver: string
  publicKey: string
  /** Only what the device proved while it was paired. */
  capabilities: readonly SignerCapability[]
  /** Belongs to the driver. Never a secret: it is in backups. */
  driverState?: string
}

export type SignerKey = {
  readonly publicKey: Uint8Array
  readonly capabilities: readonly SignerCapability[]
  readonly driverState?: string
  /** After `create`: the device had a PIN before, so its old recovery code counts and not the new one. */
  readonly keptCode?: boolean
}

export interface SignerSession extends SignerKey {
  /** One 64-byte signature for each slot, in the same order. `message` is for a sheet of the system. */
  sign(job: SigningJob, options: { signal: AbortSignal; message: string }): Promise<readonly Uint8Array[]>
  /** Never rejects. A second call is fine. */
  close(result?: { success: boolean; message?: string }): Promise<void>
}

export type OpenSigner = {
  transport: SignerTransport
  network: NetworkName
  /** Absent while pairing. */
  record?: SignerRecordV1
  pin?: string
  /** Without it a driver must not spend the last try. */
  lastTry?: boolean
  /** The user confirmed that this is another device with the same key. */
  acceptOther?: boolean
  message: string
  signal: AbortSignal
}

export type NewSigner = { seed: Uint8Array; pin: string; recoveryCode: string }

/** Opens a device and returns raw signatures. It never asks the user anything and checks nothing for others. */
export interface SignerDriver {
  /** Stored in the record. Never rename it. */
  readonly id: string
  readonly label: string
  readonly networks: readonly NetworkName[]
  /** What one call of `sign` gets: one digest, one PSBT, or the whole job. */
  readonly signs: 'digest' | 'transaction' | 'bundle'
  /** The PIN that this app asks for. `false`: the device asks for it. */
  readonly pin: PinRule | false
  /** What this host has. Empty hides the driver. */
  transports(): Promise<readonly SignerTransport[]>
  open(options: OpenSigner): Promise<SignerSession>
  /** For devices that this app can set up. `run` must be able to go on where a lost device stopped it. */
  readonly create?: {
    readonly pin: PinRule
    newRecoveryCode(): string
    run(options: OpenSigner & NewSigner): Promise<SignerSession>
  }
}

/** Forfeits are signed while the operator's clock runs, and a missed one fails the batch swap for everybody. */
export const canJoinBatchSwap = (driver: Pick<SignerDriver, 'signs'>, transport?: SignerTransport): boolean =>
  driver.signs === 'digest' && transport?.approval === 'session'

/** `undefined`: not for this build. The caller must leave the stored value as it is. */
export function parseSignerRecord(value: unknown): SignerRecordV1 | undefined {
  const record = value as Partial<SignerRecordV1> | null | undefined
  const valid =
    record?.version === 1 &&
    typeof record.driver === 'string' &&
    typeof record.publicKey === 'string' &&
    /^0[23][0-9a-f]{64}$/.test(record.publicKey) &&
    Array.isArray(record.capabilities) &&
    record.capabilities.every((capability) => capabilities.includes(capability)) &&
    ['undefined', 'string'].includes(typeof record.driverState)
  return valid ? (record as SignerRecordV1) : undefined
}

export type SignerPrompt = { title: string } & (
  | { kind: 'pin'; rule: PinRule; triesLeft?: number; wrong: boolean; submit(pin: string): void }
  | { kind: 'present'; message: string }
  | { kind: 'signing'; message: string; done: number; total: number }
  | { kind: 'other-signer'; accept(): void }
  | { kind: 'unlock'; retry(): void }
)

export type SignerLinkState = {
  readonly transport?: SignerTransport
  /** There is an open session. With `approval: 'session'` it signs without asking again. */
  readonly connected: boolean
  /** Work without a user action was refused and still waits. */
  readonly waiting: boolean
  readonly prompt?: SignerPrompt
}

/** Who asks for a signature: a payment must never sign the refund of another swap. */
export type SignerUser = 'wallet' | 'swaps'

export type SignerRunOptions = {
  /** The action also covers waiting work of the swap client. */
  swaps?: boolean
  /** Set the device up with new words instead of opening it. */
  create?: NewSigner
}

/** One for each wallet, and the only place that asks the user for the device. */
export interface SignerLink {
  readonly driver: SignerDriver
  subscribe(listener: () => void): () => void
  getSnapshot(): SignerLinkState
  /** From now on only this signer counts. `onChange` gets the record when its `driverState` changed. */
  adopt(record: SignerRecordV1, onChange?: (record: SignerRecordV1) => void): void
  /** Runs an action that the user started. `title` is on every prompt. Returns the promise of the action itself. */
  run<T>(title: string, action: () => Promise<T>, options?: SignerRunOptions): Promise<T>
  /** Inside `run`: opens the device if needed, and says which key it holds. */
  connect(): Promise<SignerKey>
  /** All signatures, each one checked, or an error. */
  sign(job: SigningJob, by: SignerUser): Promise<readonly Uint8Array[]>
  /** Ends the current `run` with `cancelled`. */
  cancel(): void
  /** Like `cancel`, and closes the session. The next `run` opens it again. */
  close(): Promise<void>
}

/** Work that waits for the signer. `run` belongs inside `SignerLink.run`, with `swaps` as given here. */
export type SignerTask = {
  readonly kind: 'interrupted-send' | 'swaps' | 'recover-coins' | 'expired-deposit' | 'operator-key'
  readonly swaps: boolean
  /** How many signatures it needs, if known. */
  readonly signatures?: number
  /** Unix seconds. After it the work is worth less or nothing. */
  readonly deadline?: number
  run(): Promise<void>
}
