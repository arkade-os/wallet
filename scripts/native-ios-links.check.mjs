import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { checkLinks, links } from './native-ios-links.mjs'

const bundleId = 'io.arkade.wallet.test'
const scheme = (link) => link.split(':')[0]

function simulator({
  registered = links.map(scheme),
  onWarmLink = () => {},
  onWait = () => {},
  afterRead = () => {},
} = {}) {
  const device = { pid: 0, started: 0, approved: [], opened: [] }
  const start = () => (device.pid = 100 + ++device.started)
  const simctl = (command, ...args) => {
    if (command === 'launch') start()
    if (command === 'terminate') device.pid = 0
    if (command === 'openurl') {
      device.opened.push([scheme(args[0]), device.pid ? 'warm' : 'cold'])
      if (device.pid) onWarmLink(device)
      else if (registered.includes(scheme(args[0]))) start()
    }
    if (args[0] === 'defaults') device.approved.push(args[3].split('-->')[1])
    if (args[0] === 'launchctl') {
      const pid = device.pid
      afterRead(device)
      return `7\t0\tcom.apple.x\n${pid || '-'}\t0\tUIKitApplication:${bundleId}[1f][rb-legacy]\n`
    }
    return ''
  }
  return { device, run: () => checkLinks('Arkade.app', bundleId, simctl, async () => onWait(device)) }
}

test('opens one warm link and one cold link for every registered scheme', async () => {
  const plist = readFileSync(new URL('../src-tauri/ios/Info.plist', import.meta.url), 'utf8')
  const [, list] = plist.match(/<key>CFBundleURLSchemes<\/key>\s*<array>([\s\S]*?)<\/array>/)
  const schemes = [...list.matchAll(/<string>([^<]+)<\/string>/g)].map((match) => match[1])
  const { device, run } = simulator()
  await run()
  assert.deepEqual(device.approved, schemes)
  assert.deepEqual(device.opened, [[schemes[0], 'warm'], ...schemes.map((name) => [name, 'cold'])])
})

test('fails when the app stops, starts again or does not know a scheme', async () => {
  const stop = (device) => (device.pid = 0)
  const restart = (device) => (device.pid += 1)
  await assert.rejects(simulator({ onWait: stop }).run(), /Launch: the app stopped/)
  await assert.rejects(simulator({ onWarmLink: stop }).run(), /Warm link: the app is not running/)
  await assert.rejects(simulator({ onWarmLink: restart }).run(), /Warm link: the app started again/)
  await assert.rejects(simulator({ registered: ['bitcoin'] }).run(), /Cold link lightning:lnbc1: the app is not running/)
})

test('rejects a cold launch that exits just after its first live process check', async () => {
  const afterRead = (device) => {
    if (device.opened.at(-1)?.[1] === 'cold') device.pid = 0
  }
  await assert.rejects(simulator({ afterRead }).run(), /Cold link .*the app stopped/)
})
