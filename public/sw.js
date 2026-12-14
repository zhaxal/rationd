const VERSION = "v8";
const SHELL = `diet-shell-${VERSION}`;
const ASSETS = `diet-assets-${VERSION}`;

const SHELL_ROUTES = ["/", "/login", "/register"];
const PRECACHE_ASSETS = ["/wasm/zxing_reader.wasm"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const [shellCache, assetCache] = await Promise.all([
        caches.open(SHELL),
        caches.open(ASSETS),
      ]);
      await Promise.all([
        ...SHELL_ROUTES.map((route) =>
          shellCache.add(new Request(route, { cache: "reload" })).catch(() => {}),
        ),
        ...PRECACHE_ASSETS.map((asset) =>
          assetCache.add(new Request(asset, { cache: "reload" })).catch(() => {}),
        ),
      ]);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith("diet-") && k !== SHELL && k !== ASSETS)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

function isImmutableAsset(url) {
  return (
    url.pathname.startsWith("/_next/static/") ||
    url.pathname.startsWith("/wasm/") ||
    /^\/(icon|apple-touch-icon)[\w-]*\.(svg|png)$/.test(url.pathname)
  );
}

function canCacheAsset(url, response) {
  const isIconOrWasm =
    url.pathname.startsWith("/wasm/") ||
    /^\/(icon|apple-touch-icon)[\w-]*\.(svg|png)$/.test(url.pathname);
  const cacheControl = response.headers.get("cache-control") || "";
  return response.ok && (isIconOrWasm || /\bimmutable\b/.test(cacheControl));
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  if (isImmutableAsset(url)) {
    event.respondWith(
      (async () => {
        const hit = await caches.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (canCacheAsset(url, res)) {
          const copy = res.clone();
          event.waitUntil(
            (async () => {
              try {
                const cache = await caches.open(ASSETS);
                await cache.put(req, copy);
              } catch {}
            })(),
          );
        }
        return res;
      })(),
    );
    return;
  }

  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cacheKey = url.pathname;
        try {
          const res = await fetch(req);
          if (res.ok && !res.redirected) {
            const copy = res.clone();
            event.waitUntil(
              (async () => {
                try {
                  const cache = await caches.open(SHELL);
                  await cache.put(cacheKey, copy);
                } catch {}
              })(),
            );
          }
          return res;
        } catch {
          return (
            (await caches.match(cacheKey)) ||
            (await caches.match("/")) ||
            new Response(
              "<!doctype html><meta charset=utf-8><title>Offline</title><body style='font:14px system-ui;padding:2rem'>Offline, and this page was never cached.",
              { status: 503, headers: { "Content-Type": "text/html" } },
            )
          );
        }
      })(),
    );
  }
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("push", (event) => {
  let payload = {
    title: "Rest complete",
    body: "Time for your next set.",
    tag: "rationd-rest-timer",
    url: "/?tab=workout",
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        payload = {
          title: typeof parsed.title === "string" && parsed.title ? parsed.title : payload.title,
          body: typeof parsed.body === "string" && parsed.body ? parsed.body : payload.body,
          tag: typeof parsed.tag === "string" && parsed.tag ? parsed.tag : payload.tag,
          url: typeof parsed.url === "string" && parsed.url ? parsed.url : payload.url,
        };
      }
    } catch {
      try {
        const text = event.data.text();
        if (text) payload.body = text;
      } catch {
        // Use defaults
      }
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: payload.tag,
      renotify: true,
      vibrate: [150, 80, 150],
      data: { url: payload.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rawUrl =
    event.notification &&
    event.notification.data &&
    typeof event.notification.data.url === "string"
      ? event.notification.data.url
      : "/?tab=workout";

  event.waitUntil(
    (async () => {
      const targetUrl = new URL(rawUrl, self.location.origin).href;
      const list = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const client of list) {
        if (new URL(client.url).origin === self.location.origin) {
          if ("navigate" in client && client.url !== targetUrl) {
            try {
              await client.navigate(targetUrl);
            } catch {
              // Navigate can reject on some browsers; still focus
            }
          }
          if ("focus" in client) {
            return client.focus();
          }
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })(),
  );
});
