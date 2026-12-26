import { parseSignerRecord, type SignerDriver } from '../types'
import { smartcardDriver } from './smartcard'

export const signerDrivers: readonly SignerDriver[] = [
  smartcardDriver({
    id: 'satochip',
    label: 'Satochip',
    // The path is one for test networks, so there is no wallet on mainnet yet.
    networks: ['testnet', 'signet', 'mutinynet', 'regtest'],
    path: "m/86'/1'/0'/0/0",
    pin: { min: 4, max: 16, digits: false },
    newPin: { min: 6, max: 16, digits: true },
  }),
]

export const findDriver = (id: string): SignerDriver | undefined => signerDrivers.find((driver) => driver.id === id)

/** A stored record and its backup must belong to this wallet, on a network the device supports. */
export function driverForRecord(value: unknown, network: unknown, publicKey: unknown): SignerDriver | undefined {
  const record = parseSignerRecord(value)
  if (!record || record.publicKey !== publicKey) return
  if (!record.capabilities.includes('tapscript') || !record.capabilities.includes('ownership-proof')) return
  const driver = findDriver(record.driver)
  if (driver?.networks.some((name) => name === network)) return driver
}
