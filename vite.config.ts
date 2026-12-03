import path from 'node:path'
import vueI18n from '@intlify/unplugin-vue-i18n/vite'
import { crx } from '@crxjs/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'
import zip from 'vite-plugin-zip-pack'
import manifest from './manifest.config.ts'
import { name, version } from './package.json'

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    rollupOptions: {
      input: {
        sidepanel: path.resolve(__dirname, 'src/sidepanel/index.html'),
        settings: path.resolve(__dirname, 'src/settings/index.html'),
        offscreen: path.resolve(__dirname, 'src/offscreen/index.html'),
        devtools: path.resolve(__dirname, 'src/devtools/index.html'),
      },
    },
  },
  plugins: [
    vue(),
    tailwindcss(),
    vueI18n({
      include: [path.resolve(__dirname, 'src/locales/*.json')],
    }),
    crx({ manifest }),
    zip({ outDir: 'release', outFileName: `crx-${name}-${version}.zip` }),
  ],
  server: {
    cors: {
      origin: [
        /chrome-extension:\/\//,
      ],
    },
  },
})
