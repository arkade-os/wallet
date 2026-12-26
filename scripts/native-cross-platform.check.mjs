import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolvePlatform, stageIosResources, tauriArguments } from './native-cross-platform.mjs'

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))

test('the simulator Keychain test app generates a scene manifest and keeps its isolated entitlements', () => {
  const project = json('../src-tauri/ios/wallet-tests/project.json')
  const settings = { ...project.settings.base, ...project.targets.KeychainTestHost.settings.base }
  assert.equal(settings.SUPPORTED_PLATFORMS, 'iphonesimulator')
  assert.equal(settings.GENERATE_INFOPLIST_FILE, 'YES')
  assert.equal(settings.INFOPLIST_KEY_UIApplicationSceneManifest_Generation, 'YES')
  assert.equal(settings.CODE_SIGN_ENTITLEMENTS, 'TestHost.entitlements')
})

test('stages the privacy manifest and camera translations before XcodeGen without overwriting existing files', () => {
  const root = mkdtempSync(join(tmpdir(), 'arkade-ios-'))
  try {
    const project = join(root, 'gen/apple')
    stageIosResources(project)
    for (const file of ['PrivacyInfo.xcprivacy', 'es.lproj/InfoPlist.strings', 'pt.lproj/InfoPlist.strings']) {
      const source = new URL(`../src-tauri/ios/resources/${file}`, import.meta.url)
      assert.deepEqual(readFileSync(join(project, 'Sources', file)), readFileSync(source))
    }
    assert.throws(() => stageIosResources(project), { code: 'ERR_FS_CP_EEXIST' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('native platform selection requires the matching desktop or Xcode host', () => {
  assert.equal(resolvePlatform('auto', 'win32'), 'windows')
  assert.equal(resolvePlatform('auto', 'darwin'), 'macos')
  assert.equal(resolvePlatform('auto', 'linux'), 'linux')
  assert.equal(resolvePlatform('ios', 'darwin'), 'ios')
  for (const [platform, host] of [['ios', 'win32'], ['ios', 'linux'], ['macos', 'linux'], ['linux', 'darwin']]) {
    assert.throws(() => resolvePlatform(platform, host), /native/)
  }
  assert.throws(() => resolvePlatform('auto', 'android'), /Unsupported/)
})

test('Windows command arguments stay intact and each other platform receives its override', () => {
  assert.deepEqual(tauriArguments('windows', 'build', ['--debug']), ['build', '--debug'])
  assert.deepEqual(tauriArguments('macos', 'build'), ['build', '--config', 'src-tauri/tauri.macos.conf.json'])
  assert.deepEqual(tauriArguments('ios', 'init', ['--ci']), ['ios', 'init', '--config', 'src-tauri/tauri.ios.conf.json', '--ci'])
  assert.equal(tauriArguments('ios', 'prepare'), null)
  assert.throws(() => tauriArguments('linux', 'init'))
  assert.throws(() => tauriArguments('ios', 'publish'))
})

test('development runs embed a finished frontend build instead of a page from another origin', () => {
  assert.deepEqual(tauriArguments('windows', 'dev', ['--release']), ['dev', '--no-dev-server', '--release'])
  assert.deepEqual(tauriArguments('linux', 'dev'), ['dev', '--no-dev-server', '--config', 'src-tauri/tauri.linux.conf.json'])
  assert.deepEqual(tauriArguments('ios', 'dev'), ['ios', 'dev', '--no-dev-server', '--config', 'src-tauri/tauri.ios.conf.json'])
  assert.match(json('../package.json').scripts['native:android'], /tauri android dev --no-dev-server /)
  const { build } = json('../src-tauri/tauri.conf.json')
  assert.equal(build.devUrl, undefined)
  assert.equal(build.beforeDevCommand.wait, true)
})

test('platform overrides retain software-wallet services without external helpers', () => {
  const base = json('../src-tauri/tauri.conf.json')
  const ios = json('../src-tauri/tauri.ios.conf.json')
  const linux = json('../src-tauri/tauri.linux.conf.json')
  const mac = json('../src-tauri/tauri.macos.conf.json')
  assert.equal(ios.bundle.externalBin, undefined)
  assert.equal(ios.bundle.resources, undefined)
  assert.equal(ios.bundle.iOS.minimumSystemVersion, '15.0')
  assert.equal(ios.bundle.iOS.infoPlist, 'ios/Info.plist')
  assert.equal(linux.bundle.resources, undefined)
  assert.equal(mac.bundle.resources, undefined)
  assert.equal(base.bundle.resources, undefined)
  assert.equal(base.bundle.externalBin, undefined)
  assert.equal(linux.bundle.linux.deb.depends, undefined)
  assert.ok(linux.bundle.linux.deb.recommends.includes('gnome-keyring'))
  assert.ok(linux.bundle.linux.deb.recommends.includes('pcscd'))
  assert.ok(linux.bundle.linux.deb.recommends.includes('xdg-desktop-portal'))
  assert.deepEqual(ios.bundle.iOS.frameworks, ['CoreNFC', 'AVFoundation'])
  assert.equal(mac.bundle.macOS.hardenedRuntime, true)
  assert.equal(mac.bundle.macOS.infoPlist, 'macos/Info.plist')
  assert.equal(mac.bundle.macOS.entitlements, 'macos/Entitlements.plist')
  const cameraEntitlements = readFileSync(new URL('../src-tauri/macos/Entitlements.plist', import.meta.url), 'utf8')
  assert.deepEqual([...cameraEntitlements.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1]),
    ['com.apple.security.device.camera'])
})

test('override fields exist in the installed Tauri configuration schema', () => {
  const schema = json('../node_modules/@tauri-apps/cli/config.schema.json')
  const ios = schema.definitions.IosConfig.properties
  for (const field of ['minimumSystemVersion', 'frameworks', 'infoPlist']) assert.ok(ios[field])
  assert.equal(ios.entitlements, undefined)
  const mac = schema.definitions.MacConfig.properties
  for (const field of ['minimumSystemVersion', 'hardenedRuntime']) assert.ok(mac[field])
  for (const field of ['depends', 'recommends']) assert.ok(schema.definitions.DebConfig.properties[field])
})

test('the wallet icon becomes a valid ICNS and fills the Android and iOS projects', () => {
  const base = json('../src-tauri/tauri.conf.json')
  const mac = json('../src-tauri/tauri.macos.conf.json')
  const icons = mac.bundle.icon ?? base.bundle.icon
  const icns = icons.find((path) => path.endsWith('.icns'))
  assert.ok(icns, 'macOS bundling requires an ICNS icon')
  assert.match(json('../package.json').scripts['native:android:init'],
    /^tauri android init && tauri icon public\/arkade-icon-512\.png --output src-tauri\/icons && /)
  const host = mkdtempSync(join(tmpdir(), 'arkade-icons-'))
  const output = join(host, 'icons')
  const android = join(host, 'gen/android/app/src/main/res')
  const ios = join(host, 'gen/apple/Assets.xcassets/AppIcon.appiconset')
  try {
    for (const project of [android, ios]) mkdirSync(project, { recursive: true })
    const cli = fileURLToPath(new URL('../node_modules/@tauri-apps/cli/tauri.js', import.meta.url))
    const source = fileURLToPath(new URL('../public/arkade-icon-512.png', import.meta.url))
    const result = spawnSync(process.execPath, [cli, 'icon', source, '--output', output], {
      cwd: host, encoding: 'utf8',
    })
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const data = readFileSync(join(output, basename(icns)))
    assert.equal(data.subarray(0, 4).toString(), 'icns')
    assert.equal(data.readUInt32BE(4), data.length)
    assert.ok(data.length > 8)
    assert.ok(existsSync(join(android, 'mipmap-xxxhdpi/ic_launcher.png')))
    assert.ok(existsSync(join(ios, 'AppIcon-512@2x.png')))
  } finally {
    rmSync(host, { recursive: true, force: true })
  }
})

test('iOS metadata preparation preserves existing Xcode work and rejects conflicts', () => {
  const script = new URL('../src-tauri/ios/prepare-host.check.py', import.meta.url)
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [fileURLToPath(script)],
    { encoding: 'utf8', shell: false })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})
