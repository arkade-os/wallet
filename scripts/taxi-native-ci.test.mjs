// @vitest-environment node
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { it } from 'vitest'
import { assertNativeReport, refs, runNativeProject } from './taxi-native-ci.mjs'

const link = 'a'.repeat(40)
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
  const ignore = await readFile(new URL('../.gitignore', import.meta.url), 'utf8')
  assert(ignore.split(/\r?\n/).includes('/.local-tests/'), 'Relay heartbeats must not trigger Tailwind reloads')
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
      git: async ([, path, , ref]) =>
        ref === 'HEAD:regtest' ? link : (refs[path.split(/[\\/]/).pop()] ?? 'b'.repeat(40)),
      loadRfq: async () => {
        loaded = true
      },
    }),
    /Wrong regtest source checkpoint/,
  )
  assert.equal(loaded, false)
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
