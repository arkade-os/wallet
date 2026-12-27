import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import ClaimSheet from '../../../screens/Wallet/Receive/ClaimSheet'
import { OperatorContext } from '../../../providers/operator'
import { ConfigContext } from '../../../providers/config'
import { LanguageContext, translate } from '../../../providers/language'
import { WalletContext } from '../../../providers/wallet'
import { deliveredAssetId, type ClaimPlan, type ReceiverClaim } from '../../../lib/receiverClaims'
import { truncatedAssetId } from '../../../lib/assets'
import { Language } from '../../../lib/types'
import { mockOperatorContextValue, mockConfigContextValue, mockWalletContextValue } from '../mocks'

const claim: ReceiverClaim = {
  transferId: 'delivery',
  receiverAddress: 'receiver',
  state: 'locked',
  claimable: true,
  updatedAt: 0,
  claim: {
    params: {
      receiverKey: '11'.repeat(32),
      senderKey: '22'.repeat(32),
      operatorKey: '33'.repeat(32),
      operatorSignerKey: '44'.repeat(32),
      dust: '330',
      topup: '330',
      assetId: { txid: 'ab'.repeat(32), groupIndex: 0 },
      locktime: '100',
      exitDelay: { type: 'blocks', value: '10' },
      recoveryRecipient: 'receiver',
      claimMode: 'recycle',
      receiverFare: { currency: 'asset', units: '1000' },
    },
    covenantAddress: 'covenant',
    outpoint: { txid: '55'.repeat(32), vout: 0 },
    assetUnits: '10000',
    fare: { currency: 'asset', units: '1000' },
    batchExpiry: { kind: 'height', value: '200' },
    recoveryLocktime: { kind: 'height', value: '100' },
    unclaimedMode: 'reclaim',
  },
}
const plan = {
  kind: 'recycle',
  coin: { value: 1000 },
  mergedSats: 1000n,
  feeUnits: 1000n,
  deliveredUnits: 9000n,
} as ClaimPlan
const assetId = deliveredAssetId(claim)!

const renderClaim = (
  shown: ReceiverClaim,
  {
    language = Language.English,
    showBalance = true,
    verified = false,
    metadata,
  }: {
    language?: Language
    showBalance?: boolean
    verified?: boolean
    metadata?: { ticker?: string; decimals?: number }
  } = {},
) =>
  render(
    <OperatorContext.Provider value={mockOperatorContextValue}>
      <ConfigContext.Provider
        value={{ ...mockConfigContextValue, config: { ...mockConfigContextValue.config, showBalance } }}
      >
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            isVerifiedAsset: () => verified,
            assetMetadataCache: new Map([[assetId, { assetId, cachedAt: 0, supply: 10000n, metadata }]]),
          }}
        >
          <LanguageContext.Provider value={{ language, t: (key, params) => translate(language, key, params) }}>
            <ClaimSheet claim={shown} plan={plan} />
          </LanguageContext.Provider>
        </WalletContext.Provider>
      </ConfigContext.Provider>
    </OperatorContext.Provider>,
  )

describe('Taxi claim asset amounts', () => {
  it.each(
    [
      {
        verified: true,
        ticker: 'USD',
        decimals: 4,
        unit: 'USD',
        delivery: '1.00',
        fare: '0.10',
        retained: '0.90',
      },
      {
        verified: false,
        ticker: 'USD',
        decimals: 4,
        unit: truncatedAssetId(assetId),
        delivery: '1',
        fare: '0.1',
        retained: '0.9',
      },
      {
        verified: true,
        ticker: '   ',
        decimals: 4,
        unit: truncatedAssetId(assetId),
        delivery: '1',
        fare: '0.1',
        retained: '0.9',
      },
      {
        verified: true,
        ticker: 'USD',
        decimals: 19,
        unit: 'atomic units',
        delivery: '10K',
        fare: '1,000',
        retained: '9,000',
      },
    ].flatMap((testCase) => [true, false].map((showBalance) => ({ ...testCase, showBalance }))),
  )(
    'uses $unit with verified=$verified, decimals=$decimals and showBalance=$showBalance',
    ({ verified, ticker, decimals, unit, delivery, fare, retained, showBalance }) => {
      renderClaim(claim, { showBalance, verified, metadata: { ticker, decimals } })
      expect(
        screen.getByText(showBalance ? `${delivery} ${unit}` : `\u2022\u2022\u2022\u2022 ${unit}`),
      ).toBeInTheDocument()
      expect(screen.getByTestId('claim-fare')).toHaveTextContent(`Fee: ${fare} ${unit} from this payment.`)
      expect(screen.getByTestId('claim-plan')).toHaveTextContent(`You receive ${retained} ${unit}.`)
      if (!verified) expect(screen.getByText('Unverified')).toBeInTheDocument()
    },
  )
})

describe('Taxi claim unclaimed note', () => {
  it.each([
    [Language.Spanish, 'Reclamar', 'Ahora no'],
    [Language.Portuguese, 'Resgatar', 'Agora não'],
  ] as const)('shows the recovery deadline and actions in %s', (language, accept, dismiss) => {
    const deadline = new Date(2027, 9, 12, 16, 17, 58)
    const recoveryLocktime = { kind: 'time', value: String(deadline.getTime() / 1000) } as const
    renderClaim({ ...claim, claim: { ...claim.claim!, recoveryLocktime } }, { language })
    expect(screen.getByTestId('unclaimed-note')).toHaveTextContent(deadline.toLocaleString(language))
    expect(screen.getByRole('button', { name: accept })).toBeEnabled()
    expect(screen.getByRole('button', { name: dismiss })).toBeEnabled()
  })

  it.each([
    ['receiver', "If you don't claim by block 100, the Taxi holds it for you."],
    ['sender', "If you don't claim by block 100, the Taxi holds it for the sender."],
  ] as const)('says the Taxi holds an unclaimed %s-owned payment', (recoveryRecipient, note) => {
    const descriptor = claim.claim!
    const owned: ReceiverClaim = {
      ...claim,
      claim: { ...descriptor, params: { ...descriptor.params, recoveryRecipient } },
    }
    renderClaim(owned)
    expect(screen.getByTestId('unclaimed-note')).toHaveTextContent(note)
  })
})
