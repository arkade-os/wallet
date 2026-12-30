// @vitest-environment node
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'

const root = mkdtempSync(join(tmpdir(), 'wallet-archives-'))
const script = 'scripts/carrier-artifacts/verify.mjs'
const vendor = 'vendor/carrier'
const installed = join(root, 'node_modules')
const client = join(installed, '@arkade-taxi/client')
const run = () => spawnSync(process.execPath, [script, '--installed'], { cwd: root, encoding: 'utf8' })

beforeAll(() => {
  mkdirSync(join(root, dirname(script)), { recursive: true })
  for (const file of [script, 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'])
    copyFileSync(file, join(root, file))
  cpSync(vendor, join(root, vendor), { recursive: true })
  const require = createRequire(import.meta.url)
  const fromClient = createRequire(require.resolve('@arkade-taxi/client'))
  for (const name of ['client', 'protocol', 'covenant']) {
    const pkg = '@arkade-taxi/' + name
    const entry = (name === 'client' ? require : fromClient).resolve(pkg)
    cpSync(dirname(dirname(entry)), join(installed, pkg), {
      recursive: true,
      filter: (path) => !path.endsWith('node_modules'),
    })
  }
  for (const name of ['@arkade-os/sdk', '@arkade-os/swap', '@scure/btc-signer']) {
    mkdirSync(dirname(join(installed, name)), { recursive: true })
    symlinkSync(realpathSync(join('node_modules', name)), join(installed, name), 'junction')
  }
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

it('accepts the exact installed Taxi packages', () => {
  const result = run()
  expect(result.status, result.stderr).toBe(0)
})

const { artifacts } = JSON.parse(readFileSync(join(vendor, 'manifest.json')))
it.each([
  [join(vendor, artifacts[0].file), (bytes) => Buffer.concat([bytes, Buffer.from('x')]), 'byte length'],
  [
    join(vendor, 'manifest.json'),
    (bytes) => bytes.toString().replace('packages/client', 'packages/other'),
    'source directory',
  ],
  [
    join(vendor, 'manifest.json'),
    (bytes) => bytes.toString().replace(artifacts[0].source.tree, '0'.repeat(40)),
    'source tree mismatch',
  ],
  ['pnpm-lock.yaml', (bytes) => bytes.toString().replace(artifacts[0].integrity, 'changed'), 'does not bind'],
  ['node_modules/@arkade-taxi/client/dist/index.js', (bytes) => bytes + ' ', 'installed bytes differ'],
])('rejects a change in %s', (file, change, reason) => {
  const path = join(root, file)
  const bytes = readFileSync(path)
  try {
    writeFileSync(path, change(bytes))
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(reason)
  } finally {
    writeFileSync(path, bytes)
  }
})

it('rejects a second SDK resolved from the client', () => {
  const sdk = join(client, 'node_modules/@arkade-os/sdk')
  mkdirSync(sdk, { recursive: true })
  try {
    writeFileSync(join(sdk, 'package.json'), '{"name":"@arkade-os/sdk","main":"index.js"}')
    writeFileSync(join(sdk, 'index.js'), '')
    expect(run().stderr).toContain('resolves another SDK')
  } finally {
    rmSync(sdk, { recursive: true, force: true })
  }
})
