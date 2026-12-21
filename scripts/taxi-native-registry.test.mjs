import assert from 'node:assert/strict'
import { it as test, vi } from 'vitest'
import { createSwapClient } from '@arkade-os/swap'
import { stableStringify, validateCard } from '@arkade-os/solver-discovery'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { nativeRegistry } from './taxi-native-registry.mjs'
import { endpoint, sanitizedError } from './taxi-native-env.mjs'
import { fundingFailure, nativeFundingDiscovery } from './taxi-native-funding.mjs'

const key = new Uint8Array(32).fill(3)
const assetId = 'ab'.repeat(34)
const options = {
  assetId,
  discoveryPubkey: hex.encode(schnorr.getPublicKey(key)),
  feedUrl: 'http://127.0.0.1:17091/price',
  relayUrl: 'wss://localhost:17443',
  commit: 'ab'.repeat(20),
}

function signedCard(update = {}) {
  const unsigned = {
    version: 0,
    name: 'wallet-native',
    discovery_pubkey: options.discoveryPubkey,
    transports: { nostr: { relays: [options.relayUrl] } },
    markets: [
      {
        base_asset: { id: 'arkade:regtest/slip44:1', name: 'Bitcoin', ticker: 'BTC', decimals: 8 },
        quote_asset: { id: `arkade:regtest/asset:${assetId}`, name: 'ARFQ', ticker: 'ARFQ', decimals: 0 },
        price_feed: options.feedUrl,
        price_feed_schema: { type: 'json', price_path: '/price' },
        price_decimals: 0,
        fee_bps: 0,
        min_base_amount: '1',
        max_base_amount: '1000000000',
        min_quote_amount: '1',
        max_quote_amount: '1000000000',
      },
    ],
    ...update,
  }
  return (
    JSON.stringify(
      { ...unsigned, sig: hex.encode(schnorr.sign(sha256(new TextEncoder().encode(stableStringify(unsigned))), key)) },
      null,
      2,
    ) + '\n'
  )
}

test('prepares the real public discovery snapshot before funding, without registry or wallet effects', async () => {
  const card = JSON.parse(signedCard())
  const fetchImpl = vi.fn(() => {
    throw new Error('Unexpected registry fetch')
  })
  const send = vi.fn(() => {
    throw new Error('Unexpected wallet spend')
  })
  const reader = vi.fn(() => {
    throw new Error('Unexpected chain read')
  })
  const broadcaster = vi.fn(() => {
    throw new Error('Unexpected chain submission')
  })
  const wallet = {
    getOperatorInfo: async () => ({ network: 'regtest', signerPubkey: options.discoveryPubkey, deprecatedSigners: [] }),
    send,
    getOutputIndexer: reader,
    getSubmitProvider: broadcaster,
  }
  const unavailable = createSwapClient({
    wallet,
    fetchImpl,
    discovery: {
      registryUrl: null,
      localCards: [{ card, network: 'regtest' }],
      network: 'regtest',
      transportCards: null,
    },
  })
  await assert.rejects(unavailable.markets(), (error) => error.name === 'DiscoverySnapshotUnavailable')
  await unavailable[Symbol.asyncDispose]()
  const discovery = await nativeFundingDiscovery(card, assetId, options.feedUrl, fetchImpl)
  const client = createSwapClient({ wallet, fetchImpl, discovery })
  try {
    const markets = await client.markets()
    assert.equal(markets.length, 1)
    assert.equal(markets[0].backend, 'rfq')
    assert.equal(markets[0].solver, 'wallet-native')
    const resolution = await client.resolve({
      give: 'arkade:regtest/slip44:1',
      take: `arkade:regtest/asset:${assetId}`,
      amount: 3000n,
      amountOn: 'give',
    })
    assert.equal(resolution.eligible, 1)
    assert.equal(resolution.market.backend, 'rfq')
    assert.deepEqual(discovery.snapshot[0].transports, card.transports)
    assert.equal(discovery.snapshot[0].discovery_pubkey, card.discovery_pubkey)
    assert.equal(resolution.snapshot.source, 'injected')
    for (const effect of [fetchImpl, send, reader, broadcaster]) assert.equal(effect.mock.calls.length, 0)
  } finally {
    await client[Symbol.asyncDispose]()
  }
})

test('refuses invalid, wrong-asset and wrong-feed funding snapshots before any provider effects', async () => {
  const fetchImpl = vi.fn(() => {
    throw new Error('Unexpected registry fetch')
  })
  await assert.rejects(
    nativeFundingDiscovery(JSON.parse(signedCard({ version: 99 })), assetId, options.feedUrl, fetchImpl),
    /discovery failed/,
  )
  await assert.rejects(
    nativeFundingDiscovery(JSON.parse(signedCard()), 'cd'.repeat(34), options.feedUrl, fetchImpl),
    /does not serve/,
  )
  await assert.rejects(
    nativeFundingDiscovery(JSON.parse(signedCard()), assetId, 'http://127.0.0.1:19999/price', fetchImpl),
    /does not serve/,
  )
  assert.equal(fetchImpl.mock.calls.length, 0)
})

test('preserves the original signed card and enriches every flat market with authentic rendezvous', () => {
  const raw = signedCard()
  const before = raw
  const card = validateCard(JSON.parse(raw)).value
  assert.ok(card)
  const index = nativeRegistry(raw, options)
  assert.equal(raw, before)
  assert.equal(index.version, 0)
  assert.equal(index.network, 'regtest')
  assert.equal(index.commit, options.commit)
  assert.deepEqual(
    index.markets,
    card.markets.map((market) => ({
      ...market,
      solver: card.name,
      discovery_pubkey: card.discovery_pubkey,
      transports: card.transports,
    })),
  )
  assert.equal(JSON.parse(raw).sig, card.sig)
})

test('accepts actual format1 cards while keeping the index at format0', () => {
  assert.equal(nativeRegistry(signedCard({ version: 1 }), options).version, 0)
})

test('refuses a post-sign feed rewrite', () => {
  const changed = JSON.parse(signedCard())
  changed.markets[0].price_feed = 'http://127.0.0.1:19999/price'
  assert.throws(() => nativeRegistry(JSON.stringify(changed), options), /signature is invalid/)
})

test('refuses a different signer identity', () => {
  assert.throws(() => nativeRegistry(signedCard(), { ...options, discoveryPubkey: 'ff'.repeat(32) }), /identity/)
})

test('refuses a correctly signed card advertising internal ws instead of browser wss', () => {
  assert.throws(
    () =>
      nativeRegistry(signedCard({ transports: { nostr: { relays: ['ws://relay:7777', options.relayUrl] } } }), options),
    /wss relay/,
  )
})

test('refuses the wrong minted asset, feed, network and future card format', () => {
  assert.throws(() => nativeRegistry(signedCard(), { ...options, assetId: 'cd'.repeat(34) }), /BTC-to-ARFQ/)
  assert.throws(
    () => nativeRegistry(signedCard(), { ...options, feedUrl: 'http://127.0.0.1:19999/price' }),
    /exact feed/,
  )
  const card = JSON.parse(signedCard())
  card.markets[0].quote_asset.id = `arkade:signet/asset:${assetId}`
  const { sig, ...unsigned } = card
  assert.throws(() => nativeRegistry(signedCard(unsigned), options), /BTC-to-ARFQ|another network/)
  assert.throws(() => nativeRegistry(signedCard({ version: 2 }), options), /Invalid signed solver card/)
})

test('requires credential-free advertised wss endpoints and redacts private failure values', () => {
  assert.equal(endpoint({ RELAY: options.relayUrl }, 'RELAY', ['wss:']), options.relayUrl)
  assert.throws(() => endpoint({ RELAY: 'ws://localhost:7777' }, 'RELAY', ['wss:']), /credential-free/)
  assert.throws(() => endpoint({ RELAY: 'wss://user:pass@localhost' }, 'RELAY', ['wss:']), /credential-free/)
  assert.equal(
    sanitizedError(new Error('bad phrase and secret'), { ARK_MNEMONIC: 'phrase', ARKD_PASSWORD: 'secret' }),
    'bad [redacted] and [redacted]',
  )
})

test('reports only bounded public ownership fields, never failure prose or arbitrary properties', () => {
  const error = Object.assign(new Error('password=PRIVATE'), {
    fundingProofScope: {
      service: 'arkd',
      expectedProject: 'taxi-native-a1b2c3d4',
      observedProject: 'other',
      expectedHostPort: '32101',
      bindings: Array.from({ length: 20 }, () => ({ HostIp: '0.0.0.0', HostPort: '32101', privateKey: 'PRIVATE' })),
      mnemonic: 'PRIVATE',
    },
  })
  const summary = fundingFailure(error)
  assert.equal(summary.scope.bindings.length, 8)
  assert.equal(summary.scope.bindings[0].HostIp, '0.0.0.0')
  assert(!JSON.stringify(summary).includes('PRIVATE'))
  assert(!JSON.stringify(summary).includes('password'))
  assert.equal(fundingFailure(undefined).error, 'Error')
})
