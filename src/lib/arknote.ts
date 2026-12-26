import { arknoteHRP } from './constants'

export const isArkNote = (input: string): boolean => {
  const regex = new RegExp(`^${arknoteHRP}`, 'i')
  return regex.test(input) && input.length > 55
}

export const arkNoteInUrl = (hash = window.location.hash.slice(1)): string => {
  const fragment = hash.replace(/^web\+arkade:\/\//i, '')
  return isArkNote(fragment) ? fragment : ''
}
