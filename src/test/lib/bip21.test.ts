import { describe, expect, it } from 'vitest'
import fixtures from '../fixtures.json'
import { decodeBip21, encodeBip21, encodeBip21Asset, encodeBitcoinLink } from '../../lib/bip21'
import { toSatoshis } from '../../lib/format'

const ARK = 'ark1qtaxitest'
const ASSET = 'testasset'

describe('bip21 utilities', () => {
  describe('decodeBip21', () => {
    it('should decode a valid bip21 URI', () => {
      const { address, bip21, arkAddress, invoice, satoshis } = fixtures.lib.bip21
      expect(decodeBip21(bip21)).toEqual({ arkAddress, address, invoice, satoshis, lnUrl: undefined })
    })

    it('should decode a valid bip21 URI with uppercase', () => {
      const bip21 =
        'BITCOIN:?ARK=ARK1QQ4HFSSPRTCGNJZF8QLW2F78YVJAU5KLDFUGG29K34Y7J96Q2W4T4USH2JZ072D0ALD83VLWZRKDG24R40WRCM8XJW6AX7YPNJHTEZGU4A9R8D&LIGHTNING=LNURL1DP68GURN8GHJ7MRWW4EXCTNPWF4KZER99EEKSTMVDE6HYMP0VG6N2VMXX4SKXC33XYEXVVTYXUMNXEFCXQCXYEP5X9JKZCMZXVESU28Y7U'
      const { address, arkAddress, invoice, lnUrl, satoshis } = decodeBip21(bip21)
      expect(address).toBeUndefined()
      expect(arkAddress).toBe(
        'ARK1QQ4HFSSPRTCGNJZF8QLW2F78YVJAU5KLDFUGG29K34Y7J96Q2W4T4USH2JZ072D0ALD83VLWZRKDG24R40WRCM8XJW6AX7YPNJHTEZGU4A9R8D',
      )
      expect(invoice).toBeUndefined()
      expect(lnUrl).toBe(
        'LNURL1DP68GURN8GHJ7MRWW4EXCTNPWF4KZER99EEKSTMVDE6HYMP0VG6N2VMXX4SKXC33XYEXVVTYXUMNXEFCXQCXYEP5X9JKZCMZXVESU28Y7U',
      )
      expect(satoshis).toBeUndefined()
    })

    it('should decode a valid bip21 without ark address', () => {
      const bip21 =
        'BITCOIN:bcrt1pq6gt72nxevsxk5fwl3h2sx56jeah6qfzh98mksxyakkg5l0q65gsa27khh?LIGHTNING=LNURL1DP68GURN8GHJ7MRWW4EXCTNPWF4KZER99EEKSTMVDE6HYMP0VG6N2VMXX4SKXC33XYEXVVTYXUMNXEFCXQCXYEP5X9JKZCMZXVESU28Y7U'
      const { address, arkAddress, invoice, lnUrl, satoshis } = decodeBip21(bip21)
      expect(address).toBe('bcrt1pq6gt72nxevsxk5fwl3h2sx56jeah6qfzh98mksxyakkg5l0q65gsa27khh')
      expect(arkAddress).toBeUndefined()
      expect(invoice).toBeUndefined()
      expect(lnUrl).toBe(
        'LNURL1DP68GURN8GHJ7MRWW4EXCTNPWF4KZER99EEKSTMVDE6HYMP0VG6N2VMXX4SKXC33XYEXVVTYXUMNXEFCXQCXYEP5X9JKZCMZXVESU28Y7U',
      )
      expect(satoshis).toBeUndefined()
    })

    it('should decode mixed-case query parameter keys', () => {
      const bip21 =
        'bitcoin:?Ark=ARK1QQ4HFSSPRTCGNJZF8QLW2F78YVJAU5KLDFUGG29K34Y7J96Q2W4T4USH2JZ072D0ALD83VLWZRKDG24R40WRCM8XJW6AX7YPNJHTEZGU4A9R8D&Lightning=LNURL1DP68GURN8GHJ7MRWW4EXCTNPWF4KZER99EEKSTMVDE6HYMP0VG6N2VMXX4SKXC33XYEXVVTYXUMNXEFCXQCXYEP5X9JKZCMZXVESU28Y7U'
      const { arkAddress, lnUrl } = decodeBip21(bip21)
      expect(arkAddress).toBe(
        'ARK1QQ4HFSSPRTCGNJZF8QLW2F78YVJAU5KLDFUGG29K34Y7J96Q2W4T4USH2JZ072D0ALD83VLWZRKDG24R40WRCM8XJW6AX7YPNJHTEZGU4A9R8D',
      )
      expect(lnUrl).toBe(
        'LNURL1DP68GURN8GHJ7MRWW4EXCTNPWF4KZER99EEKSTMVDE6HYMP0VG6N2VMXX4SKXC33XYEXVVTYXUMNXEFCXQCXYEP5X9JKZCMZXVESU28Y7U',
      )
    })

    it('should decode a mixed-case amount key', () => {
      const { satoshis } = decodeBip21('bitcoin:bc1qexampleaddr?Amount=0.0005')
      expect(satoshis).toBe(50_000)
    })

    it.each(['alice@lnurl.test', 'lnbob@lnurl.test'])('reads a Lightning address back from our own link (%s)', (ln) => {
      const decoded = decodeBip21(encodeBitcoinLink({ lightning: ln }))
      expect(decoded.lnUrl).toBe(ln)
      expect(decoded.invoice).toBeUndefined()
    })

    it('never reads a value with @ as an invoice', () => {
      const decoded = decodeBip21('bitcoin:?lightning=lnbad@')
      expect(decoded.invoice).toBeUndefined()
      expect(decoded.lnUrl).toBeUndefined()
    })

    it('should throw an error for an invalid address', () => {
      expect(() => decodeBip21('invalidBip21')).toThrow('Invalid BIP21 URI')
    })

    it('reads the Taxi payer in any case, and the Taxi only when the request names one', () => {
      expect(decodeBip21(`bitcoin:?ark=${ARK}&ASSETID=${ASSET}&amount=500&TAXI=Receiver`).taxi).toEqual({
        payer: 'receiver',
      })
      expect(decodeBip21(`bitcoin:?ark=${ARK}&taxi=sender&taxiurl=http%3A%2F%2Flocalhost%3A7070`).taxi).toEqual({
        payer: 'sender',
        url: 'http://localhost:7070',
      })
    })

    it.each(['+', '%20'])('reads a Taxi URL padded with %s as the URL it names', (pad) => {
      const uri = `bitcoin:?ark=${ARK}&taxi=receiver&taxiurl=${pad}https%3A%2F%2Ftaxi.example${pad}`
      expect(decodeBip21(uri).taxi).toEqual({ payer: 'receiver', url: 'https://taxi.example' })
    })

    it.each([
      'taxi=https%3A%2F%2Ftaxi.example&taxipayer=receiver',
      'taxi=both',
      'taxi=receiver&taxiurl=file%3A%2F%2F%2Fetc',
      'taxi=receiver&taxiurl=https%3A%2F%2Ftaxi.example%2Fmy%20taxi',
      'taxi=receiver&taxiurl=https%3A%2F%2Ftaxi.example+tr_01',
      'taxi=receiver&taxiurl=https%3A%2F%2Ftaxi.example%20tr_01',
    ])('reads no Taxi from %s, and still reads the rest', (taxi) => {
      const out = decodeBip21(`bitcoin:?ark=${ARK}&assetid=${ASSET}&amount=500&${taxi}`)
      expect(out.taxi).toBeUndefined()
      expect(out.assetAmount).toBe('500')
    })

    it('should decode a bip21 URI with an asset ID', () => {
      const bip21 =
        'bitcoin:bcrt1pj7fdvrpdsn0cl6722tmcvwcw4yqpe46020g43nhgzl90qq4aqjrs33du9f?ark=tark1qplnj2gett9j483fchy6chaxn4y52c4g7n5djh9xua3ywdxw0ldatc3e9xcj9xpx0r5tmr0dgvu2f4s352muklg0tcxx0scnnkraajy9jgz4xl&assetId=0abcbc23c60028511880807dfe42aa16de88bd56df210a0b9135262d5d3959510000&amount=21000'
      const { address, arkAddress, assetAmount, assetId, invoice, lnUrl, satoshis } = decodeBip21(bip21)
      expect(arkAddress).toBe(fixtures.lib.bip21.arkAddress)
      expect(address).toBe(fixtures.lib.bip21.address)
      expect(assetId).toBe(fixtures.lib.bip21.assetId)
      expect(assetAmount).toBe('21000')
      expect(satoshis).toBeUndefined()
      expect(invoice).toBeUndefined()
      expect(lnUrl).toBeUndefined()
    })
  })

  describe('encodeBitcoinLink', () => {
    it('sizes the on-chain and Arkade parts with amount=', () => {
      expect(encodeBitcoinLink({ address: 'bc1x', ark: 'ark1x', lightning: 'lnbc1x', sats: 1000 })).toBe(
        'bitcoin:bc1x?ark=ark1x&lightning=lnbc1x&amount=0.00001',
      )
    })

    it('keeps a query delimiter inside a value from adding a parameter', () => {
      const link = encodeBitcoinLink({ address: 'bc1x', lightning: 'alice@lnurl.test&amount=1', sats: 1000 })
      expect(decodeBip21(link).satoshis).toBe(1000)
      expect(decodeBip21(link).lnUrl).toBe('alice@lnurl.test&amount=1')
      expect(new URLSearchParams(link.split('?')[1]).get('lightning')).toBe('alice@lnurl.test&amount=1')
    })

    it('leaves amount= out of a Lightning-only link, whose invoice or LNURL carries the amount', () => {
      expect(encodeBitcoinLink({ lightning: 'alice@lnurl.test', sats: 1000 })).toBe(
        'bitcoin:?lightning=alice@lnurl.test',
      )
    })

    it('names a Taxi only beside ark=, and decodes it back', () => {
      const taxi = { payer: 'receiver' as const, url: 'http://localhost:7070' }
      const uri = encodeBitcoinLink({ address: 'bc1x', ark: ARK, sats: 100, taxi })
      expect(uri).toBe(`bitcoin:bc1x?ark=${ARK}&amount=0.000001&taxi=receiver&taxiurl=http%3A%2F%2Flocalhost%3A7070`)
      expect(decodeBip21(uri)).toMatchObject({ satoshis: 100, taxi })
      expect(encodeBitcoinLink({ address: 'bc1x', sats: 100, taxi })).toBe('bitcoin:bc1x?amount=0.000001')
    })
  })

  describe('encodeBip21', () => {
    it('should encode a valid bip21 URI', () => {
      const { address, bip21, arkAddress, invoice, satoshis } = fixtures.lib.bip21
      expect(encodeBip21(address, arkAddress, invoice, satoshis)).toEqual(bip21)
    })

    it('should encode a valid bip21 URI without ark address', () => {
      const { address, bip21, invoice, satoshis } = fixtures.lib.bip21
      const bip21WithoutArk = bip21.replace(/([?&])ark=[^&]+(&|$)/i, '$1').replace(/&$/, '')
      expect(encodeBip21(address!, '', invoice!, satoshis!)).toEqual(bip21WithoutArk)
    })

    it('should not group the amount with thousands separators', () => {
      // 1000 BTC — large enough that Intl number formatting would insert a comma
      const uri = encodeBip21('bc1qexampleaddr', '', '', 100_000_000_000)
      expect(uri).not.toContain(',')
      expect(uri).toContain('amount=1000')
    })
  })

  describe('encodeBip21Asset taxi params', () => {
    it('names the payer, and the Taxi only when given one', () => {
      expect(encodeBip21Asset(ARK, ASSET, 500n, 0, { payer: 'receiver' })).toBe(
        `bitcoin:?ark=${ARK}&assetid=${ASSET}&amount=500&taxi=receiver`,
      )
      const taxi = { payer: 'sender' as const, url: 'https://taxi.example/a?b=c' }
      const uri = encodeBip21Asset(ARK, ASSET, 500n, 0, taxi)
      expect(uri).toBe(
        `bitcoin:?ark=${ARK}&assetid=${ASSET}&amount=500&taxi=sender&taxiurl=https%3A%2F%2Ftaxi.example%2Fa%3Fb%3Dc`,
      )
      expect(decodeBip21(uri).taxi).toEqual(taxi)
    })

    it('omits the taxi params when none are given', () => {
      expect(encodeBip21Asset(ARK, ASSET, 500n, 0)).toBe(`bitcoin:?ark=${ARK}&assetid=${ASSET}&amount=500`)
    })
  })

  describe('bip21.js tests', () => {
    it('should pass all valid tests', () => {
      const tests = fixtures.lib.bip21.valid
      tests.forEach(({ address, compliant, options, uri, urnScheme }) => {
        if (compliant !== false && !urnScheme) {
          if (typeof options?.amount !== 'undefined') {
            const satoshis = toSatoshis(Number(options?.amount))
            expect(decodeBip21(uri)).toMatchObject({ address, satoshis })
          } else {
            expect(decodeBip21(uri)).toMatchObject({ address })
          }
        }
      })
    })

    it('should throw on every invalid test', () => {
      const tests = fixtures.lib.bip21.invalid
      tests.forEach(({ exception, uri }) => {
        if (!uri) return
        expect(() => decodeBip21(uri)).toThrow(exception)
      })
    })
  })
})
