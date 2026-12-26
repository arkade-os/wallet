import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('the app shows the commit that CI names, or else the checked out one', () => {
  const repo = mkdtempSync(join(tmpdir(), 'arkade-commit-'))
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  const shown = (ARKADE_SOURCE_SHA) => {
    const env = { ...process.env, ARKADE_SOURCE_SHA }
    execFileSync(process.execPath, ['scripts/git-commit-info.js'], { cwd: repo, env, stdio: 'pipe' })
    return readFileSync(join(repo, 'src/_gitCommit.ts'), 'utf8')
  }
  try {
    for (const folder of ['scripts', 'src']) mkdirSync(join(repo, folder))
    cpSync(fileURLToPath(new URL('git-commit-info.js', import.meta.url)), join(repo, 'scripts/git-commit-info.js'))
    git('init', '-q')
    git('-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 't', '--allow-empty')
    assert.equal(shown('1234567890abcdef'), "export const gitCommit = '12345678'\n")
    assert.equal(shown(''), `export const gitCommit = '${git('rev-parse', 'HEAD').slice(0, 8)}'\n`)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
