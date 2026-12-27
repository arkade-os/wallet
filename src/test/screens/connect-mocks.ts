import type {
  AppConnection,
  AppPayment,
  PairingApp,
  PaymentRequest,
  SignatureField,
  SignatureRequest,
} from '../../lib/connect/types'
import type { ConnectContextProps } from '../../providers/connect'

export const APP_ID = 'a1'.repeat(32)
export const ADDRESS =
  'tark1qqellwhmf5w3xk7yq2e9m2sr340xg400jtxat9hdd0ungyu6s05zjtdf85uj9smyzxshf98ndakzhk4yp2qpevvuv5jrr3f9x5akcnmqtz3vyd'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

export const mockApp = (over: Partial<AppConnection> = {}): AppConnection => ({
  id: APP_ID,
  binding: { link: 'arkade+walletauth://mock', key: 'b2'.repeat(32), payoutAddress: ADDRESS },
  name: 'Skyvault',
  site: 'https://skyvault.example',
  methods: ['get_info', 'get_balance', 'ark_pay', 'ark_sign_message'],
  signingName: 'skyvault-v1',
  createdAt: Date.now() - 19 * DAY,
  announced: true,
  ...over,
})

export const mockPairingApp = (over: Partial<PairingApp> = {}): PairingApp => ({
  id: APP_ID,
  name: 'Skyvault',
  site: 'https://skyvault.example',
  methods: ['get_info', 'get_balance', 'ark_pay', 'ark_sign_message'],
  signingName: 'skyvault-v1',
  relays: ['wss://relay.example/path'],
  ...over,
})

export const mockAppPayment = (over: Partial<AppPayment> = {}): AppPayment => ({
  id: 'c3'.repeat(16),
  app: APP_ID,
  address: ADDRESS,
  amount: 250,
  fee: 0,
  state: 'sent',
  coins: [],
  validUntil: Math.floor(Date.now() / 1000),
  createdAt: Date.now() - 2 * MINUTE,
  ...over,
})

export const mockPayment = (over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  id: 'payment-1',
  app: mockApp(),
  expiresAt: Date.now() + 2 * MINUTE,
  phase: 'asking',
  kind: 'payment',
  address: ADDRESS,
  amount: 250,
  fee: 1,
  available: 12_251,
  recipient: { is: 'new' },
  ...over,
})

export const mockFields: SignatureField[] = [
  { name: 'program', format: 'program', value: 'd4'.repeat(34), own: true },
  { name: 'kind', format: 'int', value: '2' },
  { name: 'price', format: 'sats', value: '1250' },
  { name: 'nonce', format: 'bytes', value: 'e5'.repeat(32) },
]

export const mockSignature = (over: Partial<SignatureRequest> = {}): SignatureRequest => ({
  id: 'signature-1',
  app: mockApp(),
  expiresAt: Date.now() + 2 * MINUTE,
  phase: 'asking',
  kind: 'signature',
  signingName: 'skyvault-v1',
  sharedWith: [],
  fields: mockFields,
  preimage: 'f6'.repeat(80),
  digest: '07'.repeat(32),
  ...over,
})

export const mockConnectContextValue: ConnectContextProps = {
  enabled: true,
  host: 'this-tab',
  apps: [],
  payments: [],
  online: new Set([APP_ID]),
  clockWrong: false,
  requests: [],
  openLink: () => false,
  connect: () => {},
  leavePairing: () => {},
  answer: () => {},
  dismiss: () => {},
  disconnect: () => Promise.resolve(),
  mute: () => {},
}
