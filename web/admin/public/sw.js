/* Service Worker for Photo Booth Admin PWA (Native iOS 16.4+ & Desktop Web Push) */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'แจ้งเตือนตู้ Photo Booth',
    body: 'พบเหตุการณ์ใหม่ที่ต้องตรวจสอบ',
    tag: 'photobooth-alert',
    url: '/?tab=alerts',
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    }
  } catch {
    if (event.data) {
      payload.body = event.data.text();
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag: payload.tag || 'photobooth-alert',
      icon: '/icon.svg',
      badge: '/icon.svg',
      renotify: true,
      data: { url: payload.url || '/?tab=alerts' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification?.data?.url || '/?tab=alerts';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.navigate(targetUrl).catch(() => {});
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
