const version = 'filedrop-shell-v1'
const shell = ['/', '/style.css', '/admin.js', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png']
self.addEventListener('install', event => {
  event.waitUntil(caches.open(version).then(cache => cache.addAll(shell)).then(() => self.skipWaiting()))
})
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(names => Promise.all(names
    .filter(name => name.startsWith('filedrop-shell-') && name !== version)
    .map(name => caches.delete(name)))).then(() => self.clients.claim()))
})
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !shell.includes(url.pathname)) return
  event.respondWith((async () => {
    const cache = await caches.open(version)
    try {
      const response = await fetch(event.request, { signal: AbortSignal.timeout(5500) })
      if (response.ok) await cache.put(url.pathname, response.clone())
      return response
    } catch {
      return (await cache.match(url.pathname)) || Response.error()
    }
  })())
})
self.addEventListener('push', event => {
  let data = {}
  try { data = event.data.json() } catch {}
  event.waitUntil(self.registration.showNotification(data.title || 'Filedrop', {
    body: data.body || '관리 화면에서 상세 내용을 확인하세요.', icon: '/icon-192.png',
    tag: data.tag || 'filedrop', badge: '/icon-192.png'
  }))
})
self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windows =>
    windows.length ? windows[0].focus() : self.clients.openWindow('/')))
})
