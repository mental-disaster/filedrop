import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function pendingSecurity(current, releases) {
  const [major, minor, patch] = current.split('.').map(Number)
  if (!releases.some(item => item.version === 'v' + current)) throw Error('Pinned Node version missing from index')
  return releases.filter(item => {
    const [m, n, p] = item.version.slice(1).split('.').map(Number)
    return item.security === true && m === major && (n > minor || (n === minor && p > patch))
  }).map(item => item.version)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const current = readFileSync('Dockerfile','utf8').match(/^FROM node:([\d.]+)-/m)[1]
  const res = await fetch('https://nodejs.org/dist/index.json', { signal: AbortSignal.timeout(30000) })
  if (!res.ok) throw Error('Could not get Node releases')
  const pending = pendingSecurity(current, await res.json())
  if (pending.length) throw Error('Node security updates pending: ' + pending.join(', '))
  console.log('No pending Node security update for ' + current)
}
