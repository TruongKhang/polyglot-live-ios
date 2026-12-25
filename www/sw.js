const CACHE_NAME = 'polyglot-live-ios-v7';
const APP_SHELL = [
  './',
  './index.html',
  './css/styles.css',
  './mark.svg',
  './manifest.webmanifest',
  './js/core.js',
  './js/vad.js',
  './js/speech.js',
  './js/history.js',
  './js/audio-store.js',
  './js/drive-sync.js',
  './js/security.js',
  './js/audio-dsp.js',
  './js/audio-worklet.js',
  './js/audio-capture.js',
  './js/native-bridge.js',
  './js/renderer.js',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL).catch(() => {}))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(request)
      .then(response => {
        if (response && response.ok && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(request, clone)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request)),
  );
});
