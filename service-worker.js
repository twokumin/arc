self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));

self.addEventListener('push', (event) => {
  let message = {};
  try { message = event.data ? event.data.json() : {}; } catch { message = {}; }
  event.waitUntil(self.registration.showNotification(message.title || 'ARC', {
    body: message.body || '今日の目標を決めて、ARCを始めよう。',
    icon: './assets/arc-mark.svg',
    badge: './assets/arc-mark.svg',
    tag: message.tag || 'arc-daily-goal',
    data: { url: message.url || self.registration.scope },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const destination = new URL(event.notification.data?.url || self.registration.scope, self.location.origin);
  if (destination.origin !== self.location.origin) return;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
    const existing = windows.find((client) => new URL(client.url).origin === destination.origin);
    if (existing) return existing.navigate(destination.href).then(() => existing.focus());
    return self.clients.openWindow(destination.href);
  }));
});
