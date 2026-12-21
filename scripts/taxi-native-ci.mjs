import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { writeNativeRegistry } from './taxi-native-registry.mjs'

export const refs = Object.freeze({
  solver: '3d196c3a7834c1caee0c827695eba748cb98ebfa',
  taxi: '507418fc0f00c257db2e9b31d059a68be95f0328',
})
const projects = ['Mobile Chrome', 'Google Chrome']
const registryPaths = [
  'public/solver-registry/wallet-native.card.json',
  'public/solver-registry/regtest.json',
  'public/asset-registry/regtest.json',
]
const execute = promisify(execFile)

export function assertNativeReport(report, expected) {
  assert.equal(report?.stats?.expected, expected, 'Native phase did not run every approved case')
  for (const field of ['skipped', 'unexpected', 'flaky'])
    assert.equal(report?.stats?.[field], 0, `Native phase reported ${field} cases`)
  assert.equal(report.errors?.length ?? 0, 0, 'Native phase reported errors outside a case')
}

async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((done) => child.once('exit', done))
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
  await exited.finally(() => clearTimeout(timer))
}

export async function runNativeProject({
  project,
  manual = false,
  walletRoot = process.cwd(),
  solverRoot = process.env.TAXI_NATIVE_SOLVER_ROOT ?? '.local-tests/native-solver',
  taxiRoot = process.env.TAXI_NATIVE_TAXI_ROOT ?? '.local-tests/native-taxi',
  git = async (args) => (await execute('git', args, { windowsHide: true, maxBuffer: 32 * 1024 * 1024 })).stdout.trim(),
  loadRfq = () => import(new URL('../regtest/lib/taxi-rfq.mjs', import.meta.url).href),
  writeRegistry = writeNativeRegistry,
} = {}) {
  const root = resolve(walletRoot)
  const solver = resolve(root, solverRoot)
  const taxi = resolve(root, taxiRoot)
  assert.equal(await git(['-C', solver, 'rev-parse', 'HEAD']), refs.solver, 'Wrong solver source checkpoint')
  assert.equal(await git(['-C', taxi, 'rev-parse', 'HEAD']), refs.taxi, 'Wrong taxi source checkpoint')
  const gitlink = await git(['-C', root, 'rev-parse', 'HEAD:regtest'])
  assert.match(gitlink, /^[0-9a-f]{40}$/, 'Wallet regtest gitlink is unavailable')
  assert.equal(
    await git(['-C', resolve(root, 'regtest'), 'rev-parse', 'HEAD']),
    gitlink,
    'Wrong regtest source checkpoint',
  )
  const prepare = async ({ env, rawCard, discoveryPubkey, solverAddress, onCleanup }) => {
    for (const path of registryPaths) {
      const file = resolve(root, path)
      const original = await readFile(file).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)))
      onCleanup(() => (original === null ? rm(file, { force: true }) : writeFile(file, original)))
    }
    await writeRegistry({ env, rawCard, discoveryPubkey, solverAddress, commit: refs.solver })
  }

  async function manualSession({ env, namespace, onCleanup, redact }) {
    let webOutput = ''
    let webError
    const { startNativeWebServer } = await import('./taxi-native-web-server.mjs')
    const web = startNativeWebServer(env, { stdio: ['ignore', 'pipe', 'pipe'] })
    onCleanup(async () => {
      const evidence = resolve(root, '.local-tests/native-evidence', namespace)
      await mkdir(evidence, { recursive: true })
      await writeFile(resolve(evidence, 'wallet-server.log'), redact(webOutput))
    })
    onCleanup(() => stopChild(web))
    web.on('error', (error) => (webError = error))
    for (const stream of [web.stdout, web.stderr]) stream?.on('data', (chunk) => (webOutput += chunk.toString()))
    const deadline = Date.now() + 120_000
    while (true) {
      if (webError) throw webError
      if (web.exitCode !== null || web.signalCode !== null) throw new Error('Native wallet server exited')
      try {
        if ((await fetch(env.TAXI_NATIVE_WALLET_URL)).ok) break
      } catch {}
      if (Date.now() >= deadline) throw new Error('Timed out waiting for manual wallet server')
      await new Promise((done) => setTimeout(done, 1000))
    }
    await new Promise((done, reject) => {
      const manualControl = createServer((request, response) => {
        const stop = request.method === 'POST' && request.url === '/stop'
        response.writeHead(stop ? 200 : 404)
        response.end()
        if (stop) done()
      })
      onCleanup(() => manualControl.listening && new Promise((done) => manualControl.close(done)))
      manualControl.once('error', reject)
      manualControl.listen(0, '127.0.0.1', () =>
        console.log(
          JSON.stringify({
            manualReady: true,
            walletUrl: env.TAXI_NATIVE_WALLET_URL,
            stopUrl: `http://127.0.0.1:${manualControl.address().port}/stop`,
            infrastructureEnv: env.TAXI_REGTEST_ENV_FILE,
            namespace,
          }),
        ),
      )
    })
  }

  const browser = async (runCommand, name, config, report, expected) => {
    await runCommand(name, 'pnpm', ['exec', 'playwright', 'test', '--config', config, `--project=${project}`])
    assertNativeReport(JSON.parse(await readFile(resolve(root, 'test-results', report), 'utf8')), expected)
  }

  const run = async (context) => {
    const { env, runCommand, root: runRoot } = context
    assert.equal(typeof runCommand, 'function', 'Native RFQ runCommand is unavailable')
    await runCommand('wallet-git-info', 'pnpm', ['git-info'])
    await runCommand('wallet-worker', 'pnpm', ['build:worker'])
    await browser(runCommand, 'playwright', 'playwright.taxi-regtest.config.ts', 'native-results.json', 8)
    await runCommand(
      'native-funding-proof',
      process.execPath,
      ['--experimental-eventsource', 'scripts/taxi-native-funding.mjs'],
      {
        timeout: 480_000,
        env: { ...env, NODE_EXTRA_CA_CERTS: resolve(runRoot, 'cert.pem'), NODE_TLS_REJECT_UNAUTHORIZED: '1' },
      },
    )
    if (manual) await manualSession(context)
    await browser(
      runCommand,
      'playwright-terminal',
      'playwright.taxi-terminal.config.ts',
      'native-terminal-results.json',
      1,
    )
    if (manual) return 'manual'
  }

  const { withTaxiRfq } = await loadRfq()
  return withTaxiRfq({ workspaceRoot: root, solverRoot: solver, taxiRoot: taxi, prepare, run })
}

function parseProjectArgs(args = process.argv.slice(2)) {
  assert(projects.includes(args[0]), 'Pass exactly Mobile Chrome or Google Chrome')
  assert(
    args.length === 1 || (args.length === 2 && args[1] === '--manual'),
    'Only --manual may follow the browser project',
  )
  const manual = args[1] === '--manual'
  assert(!manual || !process.env.CI || process.env.CI === 'false', '--manual is local only')
  return { project: args[0], manual }
}

async function cli() {
  try {
    if (process.argv[2] === '--cleanup') {
      const { cleanupTaxiRfq } = await import(new URL('../regtest/lib/taxi-rfq.mjs', import.meta.url).href)
      return await cleanupTaxiRfq()
    }
    const { project, manual } = parseProjectArgs()
    const mode = await runNativeProject({ project, manual })
    console.log(mode === 'manual' ? 'Native Taxi manual session closed' : 'Native Taxi browser project passed')
  } catch (error) {
    console.error(error?.message ?? String(error))
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await cli()
