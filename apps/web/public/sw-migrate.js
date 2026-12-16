/**
 * Lifecycle & legacy-client migration helper for Futari's prompt-based Service Worker.
 *
 * Pre-prompt builds used `registerType: 'autoUpdate'` and have no `onNeedRefresh`
 * banner or `SKIP_WAITING` sender. If a legacy tab is open when a prompt-based SW
 * installs, the new SW would otherwise stay stuck in `waiting` indefinitely until
 * every tab on the origin was closed.
 *
 * Responsibilities:
 * 1. On `install`, probe all existing window clients over a `MessageChannel`:
 *    - Modern clients (`main.tsx`) immediately reply `{ type: 'FUTARI_PROMPT_ACK' }`.
 *      When any modern client replies, we stay in `waiting` so active tabs keep their
 *      precached `worker-*.js` intact until the user reloads.
 *    - If no modern client replies (zero clients, or only legacy pre-prompt tabs),
 *      we call `self.skipWaiting()` so the next reload activates the new build.
 * 2. On `message`:
 *    - `{ type: 'FUTARI_BUILD_ID_PROBE' }` replies `{ type: 'FUTARI_BUILD_ID', buildId }` on
 *      `event.ports[0]` so uncontrolled tabs (e.g., hard refresh) can suppress false update
 *      banners when they are already running the waiting SW's exact build.
 *    - `{ type: 'SKIP_WAITING' }` explicitly promotes this waiting SW via `event.waitUntil`
 *      and acknowledges on `event.ports[0]` when provided.
 *    - `{ type: 'SKIP_WAITING_IF_SINGLE_CLIENT' }` promotes this waiting SW only when at
 *      most one window client exists (used during manual browser refresh so a sole tab
 *      actually gets the new version instead of reloading back into the old SW), and replies
 *      `{ type: 'SKIP_WAITING_RESULT', promoted }` on `event.ports[0]` when provided.
 */
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      if (clients.length === 0) {
        await self.skipWaiting();
        return;
      }

      let hasModernClient = false;
      await Promise.all(
        clients.map(
          (client) =>
            new Promise((resolve) => {
              const channel = new MessageChannel();
              const timer = setTimeout(() => {
                channel.port1.onmessage = null;
                resolve(undefined);
              }, 1000);
              channel.port1.onmessage = (ev) => {
                if (ev.data && ev.data.type === 'FUTARI_PROMPT_ACK') {
                  hasModernClient = true;
                }
                clearTimeout(timer);
                resolve(undefined);
              };
              try {
                client.postMessage({ type: 'FUTARI_PROMPT_PROBE' }, [channel.port2]);
              } catch {
                clearTimeout(timer);
                resolve(undefined);
              }
            }),
        ),
      );

      if (!hasModernClient) {
        await self.skipWaiting();
      }
    })(),
  );
});

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  if (type === 'FUTARI_BUILD_ID_PROBE') {
    try {
      if (event.ports && event.ports[0]) {
        event.ports[0].postMessage({
          type: 'FUTARI_BUILD_ID',
          buildId: self.__FUTARI_BUILD_ID__ || null,
        });
      }
    } catch {
      // Ignore closed reply ports
    }
    return;
  }

  if (type === 'SKIP_WAITING') {
    event.waitUntil(
      Promise.resolve(self.skipWaiting()).finally(() => {
        try {
          if (event.ports && event.ports[0]) {
            event.ports[0].postMessage({ type: 'SKIP_WAITING_ACK' });
          }
        } catch {
          // Ignore closed reply ports
        }
      }),
    );
    return;
  }

  if (type === 'SKIP_WAITING_IF_SINGLE_CLIENT') {
    event.waitUntil(
      self.clients
        .matchAll({
          type: 'window',
          includeUncontrolled: true,
        })
        .then((clients) => {
          const promoted = clients.length <= 1;
          const reply = () => {
            try {
              if (event.ports && event.ports[0]) {
                event.ports[0].postMessage({ type: 'SKIP_WAITING_RESULT', promoted });
              }
            } catch {
              // Ignore closed reply ports
            }
          };
          if (promoted) {
            return Promise.resolve(self.skipWaiting()).finally(reply);
          }
          reply();
          return undefined;
        }),
    );
  }
});
