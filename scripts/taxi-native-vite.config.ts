import { defineConfig } from 'vite'
import wallet from '../vite.config'
import { requiredValue } from './taxi-native-env.mjs'

export default defineConfig({
  ...wallet,
  plugins: [
    ...(wallet.plugins ?? []),
    {
      name: 'native-taxi-registry',
      configureServer({ middlewares }) {
        const files = new Map<string, string>(JSON.parse(requiredValue(process.env, 'TAXI_NATIVE_REGISTRY')))
        middlewares.use((request, response, next) => {
          const body = files.get(request.url?.split('?')[0] ?? '')
          if (body === undefined) return next()
          response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          response.end(body)
        })
      },
    },
  ],
})
