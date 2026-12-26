import { readFileSync } from 'node:fs'
import path from 'path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import eslint from 'vite-plugin-eslint'
import basicSsl from '@vitejs/plugin-basic-ssl'
import tailwindcss from '@tailwindcss/vite'
import basicAuth from './plugins/vite-plugin-basic-auth'

// https://vitejs.dev/config/
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  plugins: [
    process.env.ARKADE_NATIVE_BUILD === '1' &&
      ({
        name: 'native-bundled-html',
        generateBundle() {
          for (const name of ['LICENSE', 'NOTICE']) {
            const source = readFileSync(path.resolve(__dirname, 'src-tauri/plugins/smartcard', name))
            this.emitFile({ type: 'asset', fileName: `licenses/smartcard/${name}`, source })
          }
        },
        transformIndexHtml: (html: string) =>
          html.replace(/<script\b[^>]*src="https:\/\/plausible\.io\/js\/script\.js"[^>]*><\/script>/, ''),
      } satisfies Plugin),
    basicAuth(),
    react(),
    tailwindcss(),
    eslint({
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: ['src/test/**/*.ts', 'src/test/**/*.tsx'],
      cache: false,
    }),
    process.env.HTTPS === 'true' && basicSsl(),
  ].filter(Boolean),
  server: {
    port: 3002,
    host: true,
    allowedHosts: ['.trycloudflare.com'],
    watch: { ignored: ['**/src-tauri/**'] },
  },
  build: {
    emptyOutDir: true,
    // Tauri embeds every file of the build in the app, once for each architecture.
    sourcemap: process.env.ARKADE_NATIVE_BUILD !== '1',
    rollupOptions: {
      external: ['fs'],
    },
  },
  worker: {
    format: 'es',
  },
})
