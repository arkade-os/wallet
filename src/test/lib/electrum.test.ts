import { describe, expect, it, onTestFinished, vi } from 'vitest'

const { ElectrumWS, NativeElectrumProvider } = vi.hoisted(() => ({
  ElectrumWS: vi.fn(),
  NativeElectrumProvider: vi.fn(),
}))
vi.mock('ws-electrumx-client', () => ({ ElectrumWS }))
vi.mock('../../lib/nativeElectrum', () => ({ NativeElectrumProvider }))

import { ELECTRUM_WS_URL, getNetwork } from '@arkade-os/sdk'
import { electrumProvider } from '../../lib/electrum'

describe('electrumProvider', () => {
  it('opens one connection per network, however often the worker re-inits', () => {
    expect(electrumProvider('regtest')).toBe(electrumProvider('regtest'))
    expect(electrumProvider('mutinynet')).not.toBe(electrumProvider('regtest'))
    expect(ElectrumWS.mock.calls).toEqual([[ELECTRUM_WS_URL.regtest], [ELECTRUM_WS_URL.mutinynet]])
    expect(NativeElectrumProvider).not.toHaveBeenCalled()
  })

  it('gives the native host its own provider, also one per network', () => {
    Object.assign(window, { __ARKADE_NATIVE__: { version: 1 } })
    onTestFinished(() => void Object.assign(window, { __ARKADE_NATIVE__: undefined }))
    expect(electrumProvider('signet')).toBe(electrumProvider('signet'))
    expect(NativeElectrumProvider.mock.calls).toEqual([[ELECTRUM_WS_URL.signet, getNetwork('signet')]])
  })
})
