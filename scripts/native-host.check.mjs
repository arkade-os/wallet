import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

test('native host forbids remote frames and grants platform access only to local windows', async () => {
  const root = new URL('../src-tauri/', import.meta.url)
  const config = JSON.parse(await readFile(new URL('tauri.conf.json', root), 'utf8'))
  const framePolicy = config.app.security.csp
    .split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith('frame-src '))
  assert.equal(framePolicy, "frame-src 'none'")
  const directory = new URL('capabilities/', root)
  for (const filename of await readdir(directory)) {
    if (!filename.endsWith('.json')) continue
    const capability = JSON.parse(await readFile(new URL(filename, directory), 'utf8'))
    assert.equal(capability.remote, undefined, `${filename} must not grant native access to remote content`)
    assert.deepEqual(capability.windows, ['main'])
    for (const permission of capability.permissions)
      assert.match(permission, /:allow-/, `${filename} must name every command, not a default set`)
    if (capability.identifier === 'native-wallet') {
      assert.ok(capability.permissions.includes('wallet:allow-secret-get'))
      assert.ok(capability.permissions.includes('wallet-sql:allow-restore'))
      const smartcard = capability.permissions.filter((permission) => permission.startsWith('smartcard:'))
      const commands = ['available', 'open', 'setup', 'sign', 'close']
      assert.deepEqual(
        smartcard,
        commands.map((command) => `smartcard:allow-${command}`),
      )
    }
  }
})

test('the start script marks only the bundled page and hands new windows on iOS to the host', async () => {
  const script = await readFile(new URL('../src-tauri/src/init.js', import.meta.url), 'utf8')
  const load = (href, platform = 'desktop', framed = false) => {
    const { protocol, hostname, port } = new URL(href)
    const visited = []
    const window = { location: { protocol, hostname, port, assign: (url) => visited.push(url) }, open: () => 'window' }
    window.top = framed ? {} : window
    runInNewContext(script.replace('__PLATFORM__', platform), { window, URL })
    return { window, visited }
  }
  for (const href of ['tauri://localhost/', 'http://tauri.localhost/', 'https://tauri.localhost/']) {
    const { window } = load(href)
    assert.equal(window.__ARKADE_NATIVE__.platform, 'desktop')
    assert.equal(window.open('https://example.com'), 'window')
  }
  for (const href of ['https://example.com/', 'http://tauri.localhost:8080/', 'http://localhost:3002/'])
    assert.equal(load(href, 'ios').window.__ARKADE_NATIVE__, undefined)
  assert.equal(load('tauri://localhost/', 'ios', true).window.__ARKADE_NATIVE__, undefined)

  const { window, visited } = load('tauri://localhost/', 'ios')
  assert.equal(window.open('https://example.com', '_blank', 'noreferrer'), null)
  const explorer = 'http://localhost:7080/tx/00?tab=details#outputs'
  assert.equal(window.open(new URL(explorer)), null)
  assert.equal(window.open(), null)
  const blocked = ['javascript:void(0)', 'data:text/plain,x', 'file:///a', 'tauri://localhost', '/local', 'https://']
  for (const url of blocked) assert.equal(window.open(url), null)
  assert.deepEqual(visited, ['https://example.com', explorer])
})
