import { gateway } from './gateway.js'

const origin = new URL(process.env.DOWNLOAD_ORIGIN)
if (origin.protocol !== 'https:' || origin.origin !== process.env.DOWNLOAD_ORIGIN) {
  throw Error('Invalid DOWNLOAD_ORIGIN')
}
const server = gateway({ origin: origin.origin, host: '172.29.84.2', proxy: process.env.DOWNLOAD_PROXY })
server.listen(8084, '172.29.86.2')
process.on('SIGTERM', () => server.close())
