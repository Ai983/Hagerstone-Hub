/*
 * Hagerstone Hub service worker.
 *
 * It does two things only: shows a notification when a chat message arrives
 * while the Hub is not on screen, and opens the right chat when the
 * notification is tapped.
 *
 * It has NO fetch handler on purpose: it never caches pages, files or API
 * answers, so it cannot serve an old version of the Hub after a release.
 * Plain JavaScript (not built by Vite) so the file at /sw.js only changes when
 * this file is edited.
 */

const IOS = /iPhone|iPad|iPod/.test(self.navigator.userAgent)

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

async function hubWindows() {
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  return all.filter((w) => {
    try {
      return new URL(w.url).origin === self.location.origin
    } catch {
      return false
    }
  })
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let p = {}
      try {
        p = event.data ? event.data.json() : {}
      } catch {
        p = {}
      }

      // Number on the app icon.
      try {
        if (typeof p.badge === 'number' && self.navigator.setAppBadge) {
          if (p.badge > 0) await self.navigator.setAppBadge(p.badge)
          else await self.navigator.clearAppBadge()
        }
      } catch {
        // not supported here: ignore
      }

      // Someone looking at the Hub right now already gets the message in the
      // page (the chat itself, or the small pop-up on other Hub pages).
      // iPhone is the exception: it wants a notification for every push.
      if (!IOS && p.kind !== 'test') {
        const wins = await hubWindows()
        if (wins.some((w) => w.focused && w.visibilityState === 'visible')) return
      }

      await self.registration.showNotification(p.title || 'Hagerstone', {
        body: p.body || '',
        tag: p.tag || 'chat',
        renotify: true,
        icon: '/icons/icon-192.png',
        badge: '/icons/badge-96.png',
        timestamp: typeof p.ts === 'number' ? p.ts : Date.now(),
        // an incoming call stays on screen and buzzes until it is tapped or replaced by "Missed voice call"
        requireInteraction: !!p.call,
        vibrate: p.call ? [400, 200, 400, 200, 400, 200, 400] : undefined,
        data: { url: p.url || '/chat' },
      })
    })(),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = (event.notification.data && event.notification.data.url) || '/chat'
  event.waitUntil(
    (async () => {
      const wins = await hubWindows()
      // Prefer a Hub window that is already open: tell it which chat to show.
      const win = wins.find((w) => !new URL(w.url).pathname.startsWith('/login')) || null
      if (win) {
        win.postMessage({ type: 'chat:open', url })
        try {
          await win.focus()
        } catch {
          // the browser may refuse to focus: the window still switches chat
        }
        return
      }
      await self.clients.openWindow(url)
    })(),
  )
})
