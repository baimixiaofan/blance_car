/*
 * 平衡车遥控 PWA Service Worker：
 *   - 预缓存 App 外壳，断网/弱网也能打开页面（蓝牙仍需手机本地可用）；
 *   - 同源 GET 请求 cache-first，缓存未命中再走网络并回填；
 *   - 修改任何前端文件后记得把 CACHE 版本号 +1，手机刷新才会拿到新版。
 */
'use strict';

var CACHE = 'balance-rc-v2';
var CACHE_PREFIX = 'balance-rc-';
var ASSETS = [
  './',
  './index.html',
  './styles.css',
  './rc-core.js',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return cache.addAll(ASSETS);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        // 只清理本应用旧版本缓存，不能删同源其他应用的缓存
        if (key !== CACHE && key.indexOf(CACHE_PREFIX) === 0) {
          return caches.delete(key);
        }
        return Promise.resolve();
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') { return; }
  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) { return; }

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(function (cached) {
      if (cached) { return cached; }
      return fetch(req).then(function (resp) {
        if (resp && resp.ok) {
          var copy = resp.clone();
          caches.open(CACHE).then(function (cache) {
            cache.put(req, copy).catch(function () {});
          });
        }
        return resp;
      }).catch(function () {
        if (req.mode === 'navigate') {
          return caches.match('./index.html');
        }
        return Response.error();
      });
    })
  );
});
