#!/usr/bin/env node

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const at = (...parts) => join(REPO, ...parts)
const VENDOR = 'vendor/carrier'
const REPOSITORY = 'https://github.com/ArkLabsHQ/arkade-taxi.git'
const PINNED = {
  '@arkade-taxi/client': 'packages/client',
  '@arkade-taxi/covenant': 'packages/covenant',
  '@arkade-taxi/protocol': 'packages/protocol',
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const sorted = (values) => [...values].sort()
const isDirectory = (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false

function tarFiles(archivePath, bytes) {
  const buffer = gunzipSync(bytes)
  const files = new Map()
  let offset = 0
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const size = Number.parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim(), 8)
    offset += 512
    assert(
      Number.isSafeInteger(size) && size >= 0 && offset + size <= buffer.length,
      `${archivePath}: invalid tar member ${name}`,
    )
    const path = prefix ? prefix + '/' + name : name
    assert(
      header[156] === 0 || header[156] === 48,
      `${archivePath}: unsupported tar type ${header[156]} for ${path} (regular files only, no PAX or GNU long names)`,
    )
    const relative = path.slice('package/'.length)
    assert(
      path.startsWith('package/') &&
        !path.includes('\\') &&
        relative.split('/').every((part) => part && part !== '.' && part !== '..') &&
        !files.has(relative),
      archivePath + ': unsupported package member ' + path,
    )
    files.set(relative, buffer.subarray(offset, offset + size))
    offset += Math.ceil(size / 512) * 512
  }
  return files
}

function assertInstalledArchive(pending, packageRoot) {
  const walk = (directory, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (!prefix && entry.name === 'node_modules' && isDirectory(path)) continue
      const relative = `${prefix}${entry.name}`
      if (entry.isDirectory()) {
        walk(path, `${relative}/`)
        continue
      }
      assert(entry.isFile(), `${packageRoot}: installed file is not regular: ${relative}`)
      assert(pending.has(relative), `${packageRoot}: unexpected installed file: ${relative}`)
      assert(readFileSync(path).equals(pending.get(relative)), `${packageRoot}: installed bytes differ: ${relative}`)
      pending.delete(relative)
    }
  }
  walk(packageRoot)
  assert.equal(pending.size, 0, `${packageRoot}: missing installed files: ${[...pending.keys()].join(', ')}`)
}

function packageRootFrom(fromFile, name) {
  let directory = dirname(createRequire(realpathSync(fromFile)).resolve(name))
  while (!existsSync(join(directory, 'package.json')) || readJson(join(directory, 'package.json')).name !== name) {
    const parent = dirname(directory)
    assert(parent !== directory, `${name} is not resolvable from ${fromFile}`)
    directory = parent
  }
  return directory
}

function yamlOverride(yaml, name) {
  const prefix = `  '${name}':`
  const line = yaml.split('\n').find((entry) => entry.startsWith(`${prefix} `))
  return line?.slice(prefix.length).trim().replace(/^'|'$/g, '')
}

assert(existsSync(at(VENDOR)), `${VENDOR} is missing; the frozen archives are not in this tree`)

const manifest = readJson(at(VENDOR, 'manifest.json'))
const artifacts = manifest.artifacts ?? []
const byName = new Map(artifacts.map((artifact) => [artifact.package, artifact]))
assert.deepEqual(sorted(byName.keys()), sorted(Object.keys(PINNED)), 'manifest must cover the pinned packages')
const vendorFiles = readdirSync(at(VENDOR)).filter((name) => name !== 'manifest.json')
assert.deepEqual(
  sorted(vendorFiles),
  sorted(artifacts.map((artifact) => artifact.file)),
  `${VENDOR} must hold exactly the manifest archives`,
)

const archives = new Map()
for (const artifact of artifacts) {
  const bytes = readFileSync(at(VENDOR, artifact.file))
  assert.equal(bytes.length, artifact.bytes, `${artifact.file} byte length does not match manifest`)
  assert.equal(sha256(bytes), artifact.sha256, `${artifact.file} sha256 does not match manifest`)
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  assert.equal(artifact.integrity, integrity, artifact.file + ' integrity mismatch')
  assert(
    artifact.license && artifact.toolchain?.node && artifact.toolchain?.pnpm && artifact.toolchain?.command,
    artifact.file + ' is missing build provenance',
  )
  const files = tarFiles(artifact.file, bytes)
  archives.set(artifact.package, files)
  const member = files.get('package.json')
  assert(member, `${artifact.file} carries no package/package.json`)
  const declared = JSON.parse(member.toString('utf8'))
  assert.equal(declared.name, artifact.package, `${artifact.file} package name mismatch`)
  assert.equal(declared.version, artifact.version, `${artifact.file} version mismatch`)
  assert.equal(artifact.source?.repository, REPOSITORY, `${artifact.file} source repository mismatch`)
  assert.equal(artifact.source?.commit, artifacts[0].source.commit, 'Taxi sources must use the same commit')
  assert.equal(artifact.source?.directory, PINNED[artifact.package], `${artifact.file} source directory mismatch`)
  for (const field of ['commit', 'repositoryTree', 'tree', 'directoryTree'])
    assert.match(artifact.source?.[field] ?? '', /^[a-f0-9]{40}$/, `${artifact.file} records no source ${field}`)
  assert.equal(artifact.source?.tree, artifact.source?.directoryTree, `${artifact.file} source tree mismatch`)
  assert(
    artifact.file.endsWith(`-${artifact.version}-${artifact.source?.commit?.slice(0, 8)}.tgz`),
    `${artifact.file} does not carry version and source commit`,
  )
}

const sourceRoot = process.env.TAXI_NATIVE_TAXI_ROOT
if (sourceRoot) {
  const git = (ref) =>
    execFileSync('git', ['-C', sourceRoot, 'rev-parse', '--verify', ref], { encoding: 'utf8' }).trim()
  assert.equal(artifacts[0].source.commit, git('HEAD'), 'Taxi source commit does not match checkout')
  const repositoryTree = git('HEAD^{tree}')
  for (const { file, source } of artifacts) {
    assert.equal(source.repositoryTree, repositoryTree, `${file} repository tree does not match checkout`)
    assert.equal(
      source.directoryTree,
      git(`HEAD:${source.directory}`),
      `${file} directory tree does not match checkout`,
    )
  }
}

const root = readJson(at('package.json'))
const clientSpec = `file:./${VENDOR}/${byName.get('@arkade-taxi/client').file}`
assert.equal(root.dependencies?.['@arkade-taxi/client'], clientSpec, 'package.json must depend on the frozen client')

const workspace = readFileSync(at('pnpm-workspace.yaml'), 'utf8').replaceAll('\r\n', '\n')
const lock = readFileSync(at('pnpm-lock.yaml'), 'utf8').replaceAll('\r\n', '\n')
for (const [name, artifact] of byName) {
  const spec = `file:${VENDOR}/${artifact.file}`
  assert.equal(yamlOverride(workspace, name), spec, `pnpm-workspace.yaml must override ${name} to ${spec}`)
  assert(lock.includes(`  '${name}': ${spec}\n`), `pnpm-lock.yaml does not record the override of ${name}`)
  const keys = lock.split('\n').filter((line) => line.startsWith(`  '${name}@`))
  assert(keys.length > 0, `pnpm-lock.yaml resolves nothing for ${name}`)
  for (const line of keys) assert(line.startsWith(`  '${name}@${spec}'`), `pnpm-lock.yaml resolves ${name} elsewhere`)
  assert(
    lock.includes(`  '${name}@${spec}':\n    resolution: {integrity: ${artifact.integrity}, tarball: ${spec}}`),
    `pnpm-lock.yaml does not bind ${name} to its archive bytes`,
  )
}

const require = createRequire(at('package.json'))
let installed = true
try {
  require.resolve('@arkade-taxi/client')
} catch (error) {
  const paths = require.resolve.paths('@arkade-taxi/client') ?? []
  installed = false
  assert(
    !paths.some((dir) => existsSync(join(dir, '@arkade-taxi/client'))),
    `installed client does not resolve: ${error.message}`,
  )
}
assert(installed || !process.argv.includes('--installed'), '--installed requires an installed @arkade-taxi/client')
if (installed) {
  const client = packageRootFrom(at('package.json'), '@arkade-taxi/client')
  const sdk = packageRootFrom(at('package.json'), '@arkade-os/sdk')
  const swap = packageRootFrom(at('package.json'), '@arkade-os/swap')
  const signer = packageRootFrom(at('package.json'), '@scure/btc-signer')
  const clientManifest = join(client, 'package.json')
  const covenant = packageRootFrom(clientManifest, '@arkade-taxi/covenant')
  const protocol = packageRootFrom(clientManifest, '@arkade-taxi/protocol')
  for (const [name, packageRoot] of [
    ['@arkade-taxi/client', client],
    ['@arkade-taxi/covenant', covenant],
    ['@arkade-taxi/protocol', protocol],
  ]) {
    const artifact = byName.get(name)
    assertInstalledArchive(archives.get(name), packageRoot)
    assert.equal(readJson(join(packageRoot, 'package.json')).version, artifact.version, `${name} version mismatch`)
  }
  assert.equal(readJson(join(signer, 'package.json')).version, '2.4.1', 'wallet signer is not 2.4.1')
  for (const [name, packageRoot] of [
    ['@arkade-os/sdk', sdk],
    ['@arkade-os/swap', swap],
    ['@arkade-taxi/client', client],
    ['@arkade-taxi/covenant', covenant],
  ]) {
    const manifestPath = join(packageRoot, 'package.json')
    assert.equal(packageRootFrom(manifestPath, '@scure/btc-signer'), signer, `${name} resolves another signer`)
    if (name !== '@arkade-os/sdk')
      assert.equal(packageRootFrom(manifestPath, '@arkade-os/sdk'), sdk, `${name} resolves another SDK`)
  }
}

process.stdout.write(
  `carrier artifacts verified: ${artifacts.length} archives${installed ? ' and installed packages' : ''}\n`,
)
