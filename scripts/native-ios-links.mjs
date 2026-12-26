import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export const links = [
  'bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?amount=0.001',
  'lightning:lnbc1',
  'arkade://send?amount=1',
  'web+arkade://connect?app=test',
]

export async function checkLinks(app, bundleId, simctl, wait = sleep) {
  const pid = () => {
    const processes = simctl('spawn', 'launchctl', 'list').split('\n')
    const current = Number.parseInt(processes.find((line) => line.includes(`UIKitApplication:${bundleId}[`)), 10)
    return current > 0 ? current : 0
  }
  const until = async (probe, failure) => {
    for (let attempt = 0; attempt < 60; attempt++) {
      const result = probe()
      if (result) return result
      await wait(1000)
    }
    throw new Error(failure)
  }
  const keepsRunning = async (step) => {
    const started = await until(pid, `${step}: the app is not running`)
    await wait(10_000)
    if (pid() !== started) throw new Error(`${step}: the app stopped`)
    return started
  }

  // Without this approval iOS asks the user before a link opens the app.
  for (const link of links) {
    const caller = `com.apple.CoreSimulator.CoreSimulatorBridge-->${link.split(':')[0]}`
    simctl('spawn', 'defaults', 'write', 'com.apple.launchservices.schemeapproval', caller, '-string', bundleId)
  }
  simctl('install', app)
  simctl('launch', bundleId)
  const launched = await keepsRunning('Launch')
  simctl('openurl', links[0])
  if ((await keepsRunning('Warm link')) !== launched) throw new Error('Warm link: the app started again')
  for (const link of links) {
    simctl('terminate', bundleId)
    await until(() => pid() === 0, 'The app did not stop')
    simctl('openurl', link)
    await keepsRunning(`Cold link ${link}`)
  }
}

const simulator = (device) => (command, ...args) => {
  if (command === 'openurl') console.log(`Opening ${args[0].split(':')[0]} link`)
  else if (command !== 'spawn') console.log(`Running simctl ${command}`)
  const { status, stdout, stderr } = spawnSync('xcrun', ['simctl', command, device, ...args], { encoding: 'utf8' })
  // openurl can time out although the link opens the app, so the process list decides.
  if (status !== 0 && command !== 'openurl') throw new Error(`simctl ${command} failed: ${stderr}`)
  if (status !== 0) console.warn(`simctl openurl: ${stderr}`)
  return stdout
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [device, app] = process.argv.slice(2)
  const config = new URL('../src-tauri/tauri.conf.json', import.meta.url)
  const simctl = simulator(device)
  try {
    await checkLinks(app, JSON.parse(readFileSync(config, 'utf8')).identifier, simctl)
    console.log('The app starts, and links open it while it runs and while it does not.')
  } catch (error) {
    console.error(error.message)
    console.error(simctl('spawn', 'log', 'show', '--last', '2m', '--style', 'compact', '--predicate', 'process == "Arkade"'))
    process.exitCode = 1
  }
}
