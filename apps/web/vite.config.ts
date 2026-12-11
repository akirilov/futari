import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'node:path';

const isTauri = Boolean(process.env.TAURI_ENV_PLATFORM);

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    ...(!isTauri
      ? [
          VitePWA({
            registerType: 'autoUpdate',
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
                'Cleanroom modern solo Riichi Mahjong trainer with exact analytical EV, 4 practice modes, and 6-tab analytics.',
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
              navigateFallbackDenylist: [/^\/api\//],
              runtimeCaching: [
                {
                  urlPattern: /^\/api\//,
                  handler: 'NetworkOnly',
                },
              ],
            },
          }),
        ]
      : []),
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
      allow: [path.resolve(__dirname, '../..')],
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: false,
      },
    },
  },
});
