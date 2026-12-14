/**
 * Vite build, dev-server proxy, and PWA (Workbox) configuration for `@futari/web`.
 */

import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'prompt',
      // Registration and reload promotion are owned by `src/pwa/swUpdate.ts`.
      injectRegister: null,
      includeAssets: [
        'favicon.ico',
        'favicon.svg',
        'icon-192.png',
        'icon-512.png',
        'tiles/**/*.svg',
      ],
      manifest: {
        name: 'Futari — Solo Riichi Mahjong Trainer',
        short_name: 'Futari',
        description:
          'Cleanroom modern solo Riichi Mahjong trainer with exact analytical EV, 4 practice modes, and 7-tab analytics.',
        theme_color: '#0f2922',
        background_color: '#0b1e19',
        display: 'standalone',
        icons: [
          {
            src: '/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: '/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
          },
        ],
      },
      workbox: {
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        // Inline the Workbox runtime so `sw.js` registers its `install`/`message`
        // listeners synchronously at top level (no async AMD `define()` wrapper).
        inlineWorkboxRuntime: true,
        importScripts: ['/sw-migrate.js'],
        globIgnores: ['sw-migrate.js'],
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [
          {
            // RegExpRoute matches full url.href, so use a predicate on url.pathname
            urlPattern: ({ url }) => url.pathname.startsWith('/api/'),
            handler: 'NetworkOnly',
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      '@locales': path.resolve(__dirname, '../../locales'),
    },
  },
  worker: {
    format: 'es',
  },
  server: {
    fs: {
      allow: [__dirname, path.resolve(__dirname, '../../locales')],
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: false,
      },
    },
  },
});
