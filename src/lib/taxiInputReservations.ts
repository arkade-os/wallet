import { createTaxiInputReservations } from '@arkade-taxi/client/wallet'
import { consoleError } from './logs'
import { browserStorage } from './storage'

export const {
  read: readTaxiInputReservations,
  reconcile: reconcileTaxiInputReservations,
  reserve: reserveTaxiInputs,
  reserveClaim: reserveTaxiClaim,
  collectReservations,
} = createTaxiInputReservations({ storage: browserStorage, onError: (error, message) => consoleError(error, message) })
