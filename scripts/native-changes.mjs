import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Path prefixes that need a native build. Other web code is covered by `pnpm native:frontend` in ci.yml.
const nativePaths = [
  '.gitattributes',
  '.github/workflows/native-platforms.yml',
  '.nvmrc',
  'index.html',
  'package.json',
  'plugins/',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'public/arkade-icon-512.png',
  'public/favicon.ico',
  'rust-toolchain.toml',
  'scripts/',
  'src-tauri/',
  'src/components/Native',
  'src/hooks/useNative',
  'src/lib/clipboard.ts',
  'src/lib/native',
  'src/lib/notifications.ts',
  'src/lib/secretStore.ts',
  'src/lib/share.ts',
  'src/lib/signers/',
  'src/lib/walletRuntime.ts',
  'vite.config.ts',
  'vite.worker.config.ts',
]

export const nativeChanges = (files) =>
  files.filter((file) => !file.endsWith('.md') && nativePaths.some((path) => file.startsWith(path)))

// On a pull request HEAD is the test merge commit, so its first parent is the base branch.
export const changedFiles = (cwd) =>
  execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD'], { cwd, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pullRequest = process.env.GITHUB_EVENT_NAME === 'pull_request'
  const files = pullRequest ? nativeChanges(changedFiles()) : []
  if (pullRequest) console.log('Native files in this pull request:', files)
  appendFileSync(process.env.GITHUB_OUTPUT, `native=${!pullRequest || files.length > 0}\n`)
}
