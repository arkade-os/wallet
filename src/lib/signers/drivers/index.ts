import type { SignerDriver } from '../types'

export const signerDrivers: readonly SignerDriver[] = []

export const findDriver = (id: string): SignerDriver | undefined => signerDrivers.find((driver) => driver.id === id)
