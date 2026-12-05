import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const backend = 'http://127.0.0.1:3001'
export default defineConfig({
  plugins: [react()],
  server: { proxy: {
    '/api': backend, '/health': backend,
    '/mcp': { target: backend, bypass: req => req.method === 'GET' && req.headers.accept?.includes('text/html') ? '/index.html' : undefined },
  } },
})
