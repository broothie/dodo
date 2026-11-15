/* Shared by the production Workbox worker and the cache-free dev worker. */
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let notice;
    try { notice = event.data?.json(); } catch { return; }
    if (!notice || typeof notice.title !== 'string' || typeof notice.body !== 'string' ||
        typeof notice.accountId !== 'string' || typeof notice.tag !== 'string' ||
        typeof notice.expiresAt !== 'number' || notice.expiresAt < Date.now()) return;
    // Cookies may have changed since this subscription was created. Verify the
    // current account before showing any task text on a shared device.
    try {
      const response = await fetch('/api/auth/get-session', { credentials: 'include', cache: 'no-store' });
      if (!response.ok || (await response.json())?.user?.id !== notice.accountId) return;
    } catch { return; }
    await self.registration.showNotification(notice.title, {
      body: notice.body, tag: notice.tag, icon: '/icon-v1-192.png',
      data: { url: '/', taskId: notice.taskId, accountId: notice.accountId },
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (client) {
      await client.navigate('/');
      await client.focus();
    } else await self.clients.openWindow('/');
  })());
});
