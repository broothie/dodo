// Development notifications without caching Metro or API responses.
importScripts('/push-events.js');
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
