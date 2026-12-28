/* Keeps the staff clock, crm/clock.html, on the device, so it opens after a restart without internet.
 * It is only for that page: clock-kiosk.js registers it with that scope. The CRM and the classic dashboard never use it.
 *
 * With internet the page and its files come from the internet, as before. The copy is a full set: the page is kept only
 * when every file it names is there, so an old page never gets half of the new files.
 * No records and no names are in here. Those are in clock-store.js.
 * To take it away one day: replace this file by one that calls self.registration.unregister(). */
var KEPT = 'lvlup-staff-clock';
var PAGE = new URL('./clock.html', self.location.href).href;
var PATIENCE = 5000; // an internet that does not answer is as good as none, when there is a copy

/** Keep this page and the files it names, and drop what an older page needed. */
function keep(page) {
  return page.text().then(function (html) {
    var files = (html.match(/(?:src|href)="\.\/ui\/[^"]+"/g) || []).map(function (part) { return new URL(part.split('"')[1], PAGE).href; });
    return Promise.all(files.map(function (url) {
      return fetch(url).then(function (res) { if (!res.ok) throw new Error(url); return [url, res]; });
    })).then(function (all) {
      return caches.open(KEPT).then(function (box) {
        return Promise.all(all.map(function (one) { return box.put(one[0], one[1]); })).then(function () {
          return box.put(PAGE, new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
        }).then(function () { return box.keys(); }).then(function (keys) {
          return Promise.all(keys.map(function (one) { return one.url === PAGE || files.indexOf(one.url) >= 0 ? null : box.delete(one); }));
        });
      });
    });
  });
}
/** From the internet, or the copy when there is no answer. Without a copy it is as if this file was not here. */
function get(request, url, seen) {
  return caches.open(KEPT).then(function (box) { return box.match(url); }).then(function (copy) {
    var live = fetch(request).then(function (res) { if (res.ok && seen) seen(res.clone()); return res.status >= 500 && copy ? copy.clone() : res; });
    if (!copy) return live;
    return Promise.race([live.catch(function () { return copy; }), new Promise(function (resolve) { setTimeout(function () { resolve(copy); }, PATIENCE); })]);
  });
}

self.addEventListener('install', function (event) {
  self.skipWaiting();
  event.waitUntil(fetch(PAGE).then(function (res) { if (!res.ok) throw new Error('page'); return keep(res); }));
});
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', function (event) {
  var url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (event.request.mode === 'navigate') {
    if (url.pathname !== new URL(PAGE).pathname) return;
    var after;
    event.waitUntil(new Promise(function (resolve) { after = resolve; }));
    var answer = get(event.request, PAGE, function (page) { after(keep(page).catch(function () { /* the copy from before stays */ })); });
    answer.then(function () { setTimeout(after, PATIENCE); }, after);
    event.respondWith(answer);
  } else event.respondWith(get(event.request, url.href));
});
