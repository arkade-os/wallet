import type { NetworkName } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { translate } from '../../i18n'
import { getActiveLanguage } from '../../language'
import { invokeHost } from '../../nativeBridge'
import { newRequestId } from '../../requestId'
import { orAbort } from '../abort'
import {
  SignerError,
  type OpenSigner,
  type PinRule,
  type SignerDriver,
  type SignerErrorDetail,
  type SignerErrorKind,
  type SignerSession,
} from '../types'

const WAIT_FOR_CARD_MS = 60_000

const t = (key: string): string => translate(getActiveLanguage(), key)

/** What the host answers when it cannot do something. Everything else is `failed`. */
const refusals: Record<string, [kind: SignerErrorKind, text?: () => string, detail?: SignerErrorDetail]> = {
  ABSENT: ['absent'],
  BAD_RESPONSE: ['invalid-result'],
  BLOCKED: ['locked', () => t('smartcard.blocked'), { triesLeft: 0 }],
  BUSY: ['busy'],
  DISABLED: ['absent', () => t('smartcard.unavailable')],
  EMPTY: ['unsupported', () => t('smartcard.empty')],
  MULTIPLE: ['wrong-signer', () => t('smartcard.multiple')],
  NFC_OFF: ['unsupported', () => t('smartcard.nfcOffOnCard')],
  NOT_EMPTY: ['unsupported', () => t('smartcard.notEmpty')],
  OLD_APPLET: ['unsupported', () => t('smartcard.oldApplet')],
  OTHER_CARD: ['wrong-signer', undefined, { canAccept: true }],
  SCHNORR_OFF: ['unsupported', () => t('smartcard.schnorrOff')],
  TWO_FACTOR: ['unsupported', () => t('smartcard.twoFactor')],
  UNAVAILABLE: ['absent', () => t('smartcard.unavailable')],
  USER_CANCELLED: ['cancelled'],
}

function toSignerError(cause: unknown): SignerError {
  const answer = cause instanceof Error ? cause.message : ''
  const [, pinCode, tries] = /^(LOCKED|WRONG_PIN): (\d+)$/.exec(answer) ?? []
  const triesLeft = Number(tries)
  const wrongPin = pinCode === 'WRONG_PIN'
  if (triesLeft) return new SignerError('locked', undefined, { triesLeft, wrongPin, cause })
  const [code = ''] = /^[A-Z_]+(?=$|: )/.exec(answer) ?? []
  const [kind, text, detail] = refusals[pinCode ? 'BLOCKED' : code] ?? ['failed']
  return new SignerError(kind, text?.(), { ...detail, cause })
}

const isHex = (value: unknown, bytes: number): value is string =>
  typeof value === 'string' && value.length === bytes * 2 && /^[0-9a-f]*$/.test(value)

/** A damaged state counts as none: the key of the card is compared in any case. */
function readState(driverState = '{}'): { path?: string; identity?: string } {
  try {
    const { path, identity } = JSON.parse(driverState)
    return { path: typeof path === 'string' ? path : undefined, identity: isHex(identity, 32) ? identity : undefined }
  } catch {
    return {}
  }
}

type CardFamily = {
  id: string
  label: string
  networks: readonly NetworkName[]
  /** Where new wallets have their key. A wallet keeps its path, also when this one changes. */
  path: string
  pin: PinRule
  newPin: PinRule
}

/** One family of cards over the native plugin, which speaks the protocol of the card. */
export function smartcardDriver(family: CardFamily): SignerDriver {
  type Reply = Record<string, unknown> | null

  async function connect(
    command: 'open' | 'setup',
    args: { path: string } & Record<string, unknown>,
    { message, signal }: OpenSigner,
  ): Promise<SignerSession> {
    const session = newRequestId()
    const close: SignerSession['close'] = (result) =>
      invokeHost<void>('plugin:smartcard|close', { session, ...result }).catch(() => undefined)

    /** An abort ends the command in the host too, and does not wait for it. */
    async function call(name: string, input: Record<string, unknown>, stop: AbortSignal): Promise<Reply> {
      stop.throwIfAborted()
      const end = () => void close()
      stop.addEventListener('abort', end, { once: true })
      const reply = invokeHost<Reply>(`plugin:smartcard|${name}`, { session, ...input })
      try {
        return await orAbort(reply, stop)
      } catch (error) {
        if (!stop.aborted) throw toSignerError(error)
        // The host may have opened the card after all, and then nobody would close it.
        void reply.then(end, () => undefined)
        throw stop.reason
      } finally {
        stop.removeEventListener('abort', end)
      }
    }

    try {
      const input = { card: family.id, ...args, message, timeoutMs: WAIT_FOR_CARD_MS }
      const { publicKey, identity, keptCode } = (await call(command, input, signal)) ?? {}
      const complete = command === 'open' || typeof keptCode === 'boolean'
      if (!isHex(publicKey, 33) || !isHex(identity, 32) || !complete) throw new SignerError('invalid-result')
      return {
        publicKey: hex.decode(publicKey),
        capabilities: ['tapscript', 'ownership-proof', 'ecdsa'],
        driverState: JSON.stringify({ path: args.path, identity }),
        keptCode: keptCode === true,
        close,
        async sign({ slots }, options) {
          const signatures: Uint8Array[] = []
          for (const { needs, digest } of slots) {
            const algorithm = needs === 'ecdsa' ? 'ecdsa' : 'schnorr'
            const slot = { algorithm, digest: hex.encode(digest), message: options.message }
            const { signature } = (await call('sign', slot, options.signal)) ?? {}
            if (!isHex(signature, 64)) throw new SignerError('invalid-result')
            signatures.push(hex.decode(signature))
          }
          return signatures
        },
      }
    } catch (error) {
      if (!signal.aborted) await close({ success: false, message: (error as SignerError).message })
      throw error
    }
  }

  return {
    id: family.id,
    label: family.label,
    networks: family.networks,
    signs: 'digest',
    pin: family.pin,
    async transports() {
      type Available = { transport: 'nfc' | 'smartcard' | null; enabled: boolean }
      try {
        const { transport, enabled } = await invokeHost<Available>('plugin:smartcard|available')
        if (transport === 'nfc') return [{ id: transport, approval: 'job', enabled }]
        if (transport === 'smartcard') return [{ id: transport, approval: 'session', enabled }]
      } catch {
        // A browser, or an app without the plugin.
      }
      return []
    },
    open(options) {
      const { record, pin, lastTry, acceptOther } = options
      const { path = family.path, identity } = readState(record?.driverState)
      return connect('open', { path, pin, lastTry, expectedIdentity: acceptOther ? undefined : identity }, options)
    },
    create: {
      pin: family.newPin,
      newRecoveryCode: () => hex.encode(crypto.getRandomValues(new Uint8Array(8))),
      run(options) {
        const { pin, lastTry, recoveryCode, seed } = options
        return connect('setup', { path: family.path, pin, lastTry, recoveryCode, seed: hex.encode(seed) }, options)
      },
    },
  }
}
