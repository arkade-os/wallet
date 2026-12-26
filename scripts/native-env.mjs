import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnv } from 'vite'

const root = resolve(fileURLToPath(import.meta.url), '../..')

export const requiredValues = ['VITE_OPERATOR_URL']
// Without the support chat values: the native content policy blocks the chat script.
export const optionalValues = [
  'VITE_LNURL_SERVER',
  'VITE_LNURL_DOMAIN',
  'VITE_VERIFIED_ASSETS_URL',
  'VITE_SENTRY_DSN',
  'VITE_NOSTR_RELAY_URL',
  'VITE_EXECUTOR_URL',
  'VITE_EXECUTOR_ENABLED',
]

export function missingValues(values, release) {
  const unset = (names) => names.filter((name) => !values[name]?.trim())
  const required = unset(requiredValues)
  if (release && required.length) {
    throw new Error(`A native release build needs ${required.join(', ')}. See docs/native-wallet.md.`)
  }
  return [...required, ...unset(optionalValues)]
}

// Tauri names the target in every build it starts, and sets TAURI_ENV_DEBUG only in debug builds.
export const isRelease = (env) => Boolean(env.TAURI_ENV_TARGET_TRIPLE) && env.TAURI_ENV_DEBUG !== 'true'

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const missing = missingValues(loadEnv('production', root, 'VITE_'), isRelease(process.env))
    if (missing.length) console.warn(`Deployment values not set: ${missing.join(', ')}. See docs/native-wallet.md.`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
