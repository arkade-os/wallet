// @vitest-environment node
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { it } from 'vitest'
import { assertNativeReport, refs, runNativeProject } from './taxi-native-ci.mjs'

const registries = [
  ['public/solver-registry/wallet-native.card.json', 'card'],
  ['public/solver-registry/regtest.json', 'solver'],
  ['public/asset-registry/regtest.json', 'assets'],
]
const link = 'a'.repeat(40)
const checkpoints =
  ({ solver = refs.solver, taxi = refs.taxi, gitlink = link, head = gitlink } = {}) =>
  async (args) =>
    args[3] === 'HEAD:regtest'
      ? gitlink
      : resolve(args[1]).endsWith('solver')
        ? solver
        : resolve(args[1]).endsWith('taxi')
          ? taxi
          : head
it('rejects incomplete, skipped, flaky or failed native coverage', () => {
  const stats = { expected: 8, skipped: 0, unexpected: 0, flaky: 0 }
  assertNativeReport({ stats, errors: [] }, 8)
  for (const field of Object.keys(stats))
    assert.throws(() =>
      assertNativeReport({ stats: { ...stats, [field]: field === 'expected' ? 7 : 1 }, errors: [] }, 8),
    )
  assert.throws(() => assertNativeReport({ stats, errors: [{ message: 'Worker failed' }] }, 8))
})
it('requires recursive submodules and the solver/taxi workflow pins', async () => {
  const workflow = await readFile(new URL('../.github/workflows/playwright.yml', import.meta.url), 'utf8')
  const job = workflow.slice(workflow.indexOf('\n  taxi-native:'))
  const checkout = job.match(/- uses: actions\/checkout@\S+\n\s+with:\n([\s\S]*?)(?=\n\s+- uses:)/)[1]
  assert.match(checkout, /^\s+submodules: recursive\r?$/m)
  assert.doesNotMatch(checkout, /^\s+repository:/m)
  const pins = new Map(
    [...job.matchAll(/^\s+repository: (\S+)\r?\n\s+ref: ([a-f0-9]{40})\r?$/gm)].map(([, repo, ref]) => [repo, ref]),
  )
  assert.deepEqual(Object.keys(refs).sort(), ['solver', 'taxi'])
  assert(Object.isFrozen(refs))
  assert.equal(refs.solver, pins.get('arkade-os/intent-solver'))
  assert.equal(refs.taxi, pins.get('ArkLabsHQ/arkade-taxi'))
})
it('rejects a mismatched regtest gitlink before loading shared RFQ setup', async () => {
  let loaded = false
  await assert.rejects(
    runNativeProject({
      project: 'Google Chrome',
      walletRoot: 'wallet',
      solverRoot: 'solver',
      taxiRoot: 'taxi',
      git: checkpoints({ head: 'b'.repeat(40) }),
      loadRfq: async () => {
        loaded = true
      },
    }),
    /Wrong regtest source checkpoint/,
  )
  assert.equal(loaded, false)
})
it('wires prepare/run into shared RFQ and restores registries after success or failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'taxi-native-wallet-'))
  try {
    for (const [path, content] of registries) {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await writeFile(join(root, path), `old-${content}`)
    }
    const calls = []
    const hooks = []
    const env = { TAXI_NATIVE_WALLET_URL: 'http://127.0.0.1:3002', TAXI_REGTEST_ENV_FILE: join(root, 'infra.env') }
    const ctxRoot = join(root, '.local-tests', 'taxi-native-a1b2c3d4')
    const writeRegistry = async (args) => {
      calls.push(['registry', args])
      for (const [path] of registries) await writeFile(join(root, path), 'generated')
    }
    const runCommand = async (name, _command, _args, options = {}) => {
      calls.push([name, options])
      if (!name.startsWith('playwright')) return ''
      const dir = join(root, 'test-results')
      await mkdir(dir, { recursive: true })
      const expected = name === 'playwright' ? 8 : 1
      const report = name === 'playwright' ? 'native-results.json' : 'native-terminal-results.json'
      await writeFile(
        join(dir, report),
        JSON.stringify({ stats: { expected, skipped: 0, unexpected: 0, flaky: 0 }, errors: [] }),
      )
      return ''
    }
    const context = {
      env,
      runCommand,
      root: ctxRoot,
      namespace: 'taxi-native-a1b2c3d4',
      rawCard: '{"card":1}',
      discoveryPubkey: '02' + 'a'.repeat(64),
      solverAddress: 'ark1mock',
      redact: (text) => text,
      onCleanup: (hook) => hooks.push(hook),
    }
    const rfq = {
      withTaxiRfq: async ({ solverRoot, taxiRoot, prepare, run }) => {
        assert.equal(solverRoot, resolve(root, 'solver'))
        assert.equal(taxiRoot, resolve(root, 'taxi'))
        try {
          await prepare(context)
          return await run(context)
        } finally {
          while (hooks.length) await hooks.pop()()
        }
      },
    }
    const options = {
      walletRoot: root,
      solverRoot: 'solver',
      taxiRoot: 'taxi',
      git: checkpoints(),
      loadRfq: async () => rfq,
      writeRegistry,
    }
    const assertRestored = async () => {
      for (const [path, content] of registries) assert.equal(await readFile(join(root, path), 'utf8'), `old-${content}`)
    }
    await runNativeProject({ ...options, project: 'Google Chrome' })
    assert.deepEqual(
      calls.map(([name]) => name),
      ['registry', 'wallet-git-info', 'wallet-worker', 'playwright', 'native-funding-proof', 'playwright-terminal'],
    )
    assert.equal(calls[0][1].commit, refs.solver)
    assert.equal(calls[0][1].env, env)
    assert.deepEqual(calls[0][1].rawCard, '{"card":1}')
    assert.equal(calls[4][1].env.NODE_EXTRA_CA_CERTS, join(ctxRoot, 'cert.pem'))
    assert.equal(calls[4][1].env.NODE_TLS_REJECT_UNAUTHORIZED, '1')
    assert.equal(calls[4][1].env.TAXI_NATIVE_WALLET_URL, env.TAXI_NATIVE_WALLET_URL)
    await assertRestored()
    await assert.rejects(
      runNativeProject({
        ...options,
        project: 'Mobile Chrome',
        writeRegistry: async (args) => {
          await writeRegistry(args)
          throw new Error('registry failed')
        },
      }),
      /registry failed/,
    )
    await assertRestored()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
it('refuses a manual session in CI before loading RFQ setup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'taxi-native-manual-'))
  try {
    const script = fileURLToPath(new URL('./taxi-native-ci.mjs', import.meta.url))
    const result = await promisify(execFile)(process.execPath, [script, 'Google Chrome', '--manual'], {
      cwd: root,
      env: { ...process.env, CI: 'true' },
      windowsHide: true,
    }).catch((error) => error)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /--manual is local only/)
    await assert.rejects(readFile(join(root, '.local-tests/native-ci-state.json')), { code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
