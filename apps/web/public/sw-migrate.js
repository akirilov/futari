/**
 * Legacy-client migration helper for Futari's prompt-based Service Worker.
 *
 * Pre-prompt builds used `registerType: 'autoUpdate'` and have no `onNeedRefresh`
 * banner or `SKIP_WAITING` sender. If a legacy tab is open when a prompt-based SW
 * installs, the new SW would otherwise stay stuck in `waiting` indefinitely until
 * every tab on the origin was closed.
 *
 * On `install`, we probe all existing window clients over a `MessageChannel`:
 * - Modern clients (`main.tsx`) immediately reply `{ type: 'FUTARI_PROMPT_ACK' }`.
 *   When any modern client replies, we stay in `waiting` so active tabs keep their
 *   precached `worker-*.js` intact until the user clicks the Reload banner.
 * - If no modern client replies (zero clients, or only legacy pre-prompt tabs),
 *   we call `self.skipWaiting()` so the next reload immediately activates the new
 *   build and its prompt-based update flow.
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
              }, 500);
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
