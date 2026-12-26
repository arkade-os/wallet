import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { isRelease, missingValues, optionalValues, requiredValues } from './native-env.mjs'

const operator = { VITE_OPERATOR_URL: 'https://operator.example' }
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('names every missing value, and counts an empty one as missing', () => {
  assert.deepEqual(missingValues({}, false), [...requiredValues, ...optionalValues])
  assert.deepEqual(missingValues({ ...operator, VITE_LNURL_SERVER: ' ' }, true), optionalValues)
})

test('only a release build started by Tauri needs the operator', () => {
  assert.throws(() => missingValues({ VITE_OPERATOR_URL: '' }, true), /VITE_OPERATOR_URL/)
  assert.equal(isRelease({ TAURI_ENV_TARGET_TRIPLE: 'aarch64-linux-android' }), true)
  assert.equal(isRelease({ TAURI_ENV_TARGET_TRIPLE: 'aarch64-linux-android', TAURI_ENV_DEBUG: 'true' }), false)
  assert.equal(isRelease({}), false)
})

test('the frontend build stops a release without an operator before it builds', () => {
  assert.match(JSON.parse(read('../package.json')).scripts['native:frontend'], /^node scripts\/native-env\.mjs && /)
  // The native workflow sets these names for the whole job, also while it runs this check.
  const unset = Object.fromEntries([...requiredValues, ...optionalValues].map((name) => [name, '']))
  const env = { ...process.env, ...unset, TAURI_ENV_TARGET_TRIPLE: 'x86_64-pc-windows-msvc', TAURI_ENV_DEBUG: '' }
  const run = (values) =>
    spawnSync(process.execPath, [fileURLToPath(new URL('native-env.mjs', import.meta.url))], {
      env: { ...env, ...values },
      encoding: 'utf8',
    })
  const failed = run({})
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /VITE_OPERATOR_URL/)
  const passed = run({ ...operator, VITE_SENTRY_DSN: 'https://key@sentry.example/1' })
  assert.equal(passed.status, 0, passed.stderr)
  assert.match(passed.stderr, /VITE_LNURL_SERVER/)
  assert.doesNotMatch(passed.stderr, /VITE_SENTRY_DSN|sentry\.example/)
})

test('the native workflow passes every deployment value', () => {
  const workflow = read('../.github/workflows/native-platforms.yml')
  for (const name of [...requiredValues, ...optionalValues]) assert.ok(workflow.includes(`${name}: \${{ vars.${name}`), name)
})
