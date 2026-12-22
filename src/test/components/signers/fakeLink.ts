import {
  SignerError,
  type SignerDriver,
  type SignerKey,
  type SignerLink,
  type SignerLinkState,
  type SignerRecordV1,
  type SignerRunOptions,
} from '../../../lib/signers/types'

export const fakeRecord: SignerRecordV1 = {
  version: 1,
  driver: 'test-card',
  publicKey: `02${'ab'.repeat(32)}`,
  capabilities: ['tapscript', 'ownership-proof', 'ecdsa'],
}

const unused = async (): Promise<never> => {
  throw new Error('The screens never call this')
}

export const fakeDriver = (changes: Partial<SignerDriver> = {}): SignerDriver => ({
  id: 'test-card',
  label: 'Test card',
  networks: ['regtest'],
  signs: 'digest',
  pin: { min: 4, max: 16, digits: false },
  transports: async () => [{ id: 'nfc', approval: 'job', enabled: true }],
  open: unused,
  create: { pin: { min: 6, max: 16, digits: true }, newRecoveryCode: () => '0123456789abcdef', run: unused },
  ...changes,
})

/** What the screens see of a link: one run at a time, and a cancel ends it. No `vi`, the preview uses it too. */
export function fakeLink(driver: SignerDriver = fakeDriver()) {
  let state: SignerLinkState = { connected: false, waiting: false }
  let running = false
  let stop: ((reason: SignerError) => void) | undefined
  const listeners = new Set<() => void>()

  const link = {
    driver,
    calls: [] as string[],
    runs: [] as { title: string; options?: SignerRunOptions }[],
    /** What the device does as soon as a screen needs it. */
    device: async (): Promise<SignerKey> => ({ publicKey: new Uint8Array(33), capabilities: [] }),
    publish(change: Partial<SignerLinkState>) {
      state = { ...state, ...change }
      listeners.forEach((listener) => listener())
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => state,
    adopt() {},
    async run<T>(title: string, action: () => Promise<T>, options?: SignerRunOptions): Promise<T> {
      if (running) throw new SignerError('busy')
      running = true
      // The screen wipes the seed afterwards, so a test has to look at a copy.
      link.runs.push({ title, options: structuredClone(options) })
      try {
        return await action()
      } finally {
        running = false
        link.publish({ prompt: undefined })
      }
    },
    connect: () =>
      new Promise<SignerKey>((resolve, reject) => {
        stop = reject
        link.device().then(resolve, reject)
      }),
    sign: unused,
    cancel() {
      link.calls.push('cancel')
      link.publish({ prompt: undefined })
      stop?.(new SignerError('cancelled'))
    },
    async close() {
      link.calls.push('close')
      link.publish({ prompt: undefined, connected: false })
      stop?.(new SignerError('cancelled'))
    },
  }
  return link satisfies SignerLink
}

export type FakeLink = ReturnType<typeof fakeLink>
