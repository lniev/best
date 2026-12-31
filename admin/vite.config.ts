import { fileURLToPath, URL } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type PreviewServer, type ViteDevServer } from 'vite'

const hostname = 'admin.localhost'

function adminHost(server: ViteDevServer | PreviewServer) {
  // Vite 默认还允许 IP、localhost 及其所有子域，必须在代理前收窄。
  server.middlewares.use((request, response, next) => {
    const port = request.socket.localPort
    const authority = port === 80 ? hostname : `${hostname}:${port}`
    if (request.headers.host?.toLowerCase() === authority) return next()
    response.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end(`请通过 http://${authority}/ 访问 Everon 平台管理。`)
  })
  server.printUrls = () => {
    const address = server.httpServer?.address()
    if (address && typeof address !== 'string') {
      server.config.logger.info(`  ➜  Everon 平台管理  http://${hostname}:${address.port}/`)
    }
  }
}

function apiOrigin(mode: string) {
  const { API_BASE_URL = 'http://127.0.0.1:4310' } = loadEnv(mode, import.meta.dirname, 'API_BASE_URL')
  const url = URL.parse(API_BASE_URL)
  if (!url || !['http:', 'https:'].includes(url.protocol) ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('API_BASE_URL 仅支持不含凭据、路径、查询参数或片段的 HTTP(S) 源地址')
  }
  return url.origin
}

export default defineConfig(({ command, mode }) => {
  const options = {
    host: '127.0.0.1',
    cors: false,
    allowedHosts: [hostname],
    strictPort: true,
    proxy: command === 'serve' ? {
      '^/api(?:/|[?]|$)': { target: apiOrigin(mode), changeOrigin: false },
    } : undefined,
  }

  return {
    plugins: [react(), {
      name: 'admin-host',
      configureServer: adminHost,
      configurePreviewServer: adminHost,
    }],
    server: { ...options, port: 4312 },
    preview: { ...options, port: 4313 },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
  }
})
