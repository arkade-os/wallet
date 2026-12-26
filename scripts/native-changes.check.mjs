import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { changedFiles, nativeChanges } from './native-changes.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

test('native, build and bridge files need a native build; web code and docs do not', () => {
  const native = [
    'src-tauri/src/lib.rs',
    'src-tauri/plugins/wallet/ios/Sources/WalletPlugin.swift',
    'scripts/native-artifacts.py',
    'scripts/csp-hash.mjs',
    'scripts/git-commit-info.js',
    'plugins/vite-plugin-basic-auth.ts',
    '.gitattributes',
    'package.json',
    'pnpm-lock.yaml',
    'rust-toolchain.toml',
    'vite.config.ts',
    'src/lib/nativeBridge.ts',
    'src/lib/signers/drivers/smartcard.ts',
    'src/components/NativeScanner.tsx',
    '.github/workflows/native-platforms.yml',
  ]
  const web = [
    'src/App.tsx',
    'src/lib/i18n.ts',
    'src/test/lib/nativePlatform.test.ts',
    'src-tauri/README.md',
    'docs/native-wallet.md',
    '.github/workflows/ci.yml',
  ]
  assert.deepEqual(nativeChanges([...web, ...native]), native)
})

test('every file that calls a native command needs a native build', () => {
  const callers = readdirSync(join(root, 'src'), { recursive: true })
    .map((file) => `src/${file.replaceAll('\\', '/')}`)
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith('src/test/'))
    .filter((file) => /\binvoke(Wallet)?Host\b|'@tauri-apps\//.test(readFileSync(join(root, file), 'utf8')))
  assert.ok(callers.includes('src/lib/nativeBridge.ts'))
  assert.deepEqual(nativeChanges(callers), callers)
})

test('only the changes of the pull request decide, and a file moved out of src-tauri counts', () => {
  const repo = mkdtempSync(join(tmpdir(), 'arkade-changes-'))
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
      stdio: 'pipe',
    })
  const commit = (file, content) => {
    writeFileSync(join(repo, file), content)
    git('add', '-A')
    git('commit', '-qm', file)
  }
  const decide = (event) => {
    const output = join(repo, '.git/output')
    writeFileSync(output, '')
    const env = { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output }
    const { status } = spawnSync(process.execPath, [join(root, 'scripts/native-changes.mjs')], { cwd: repo, env })
    return status === 0 ? readFileSync(output, 'utf8') : 'failed'
  }
  try {
    git('init', '-qb', 'master')
    mkdirSync(join(repo, 'src-tauri'))
    commit('src-tauri/lib.rs', 'fn main() {}\n'.repeat(20))
    assert.equal(decide('pull_request'), 'failed')
    git('switch', '-qc', 'pull-request')
    renameSync(join(repo, 'src-tauri/lib.rs'), join(repo, 'moved.rs'))
    commit('web.ts', 'web')
    git('switch', '-q', 'master')
    commit('base.ts', 'base')
    git('merge', '-q', '--no-ff', '-m', 'merge', 'pull-request')
    assert.deepEqual(changedFiles(repo), ['moved.rs', 'src-tauri/lib.rs', 'web.ts'])
    assert.equal(decide('pull_request'), 'native=true\n')
    commit('web.ts', 'more web')
    assert.equal(decide('pull_request'), 'native=false\n')
    assert.equal(decide('push'), 'native=true\n')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
