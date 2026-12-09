import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    // Modern browsers only — skips transpilation/polyfills the target clients don't need.
    target: 'es2022',
    rollupOptions: {
      output: {
        // Split long-lived vendor code so app updates stay small and cacheable.
        // Function form so subpath entries (react-dom/client) are captured too.
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'vendor-react'
            if (/[\\/]node_modules[\\/]framer-motion[\\/]/.test(id)) return 'vendor-motion'
          }
        },
      },
    },
  },
  server: {
    port: 5175,
    proxy: {
      // Product API (same origin in production, port 4010 in local dev)
      '/api': 'http://localhost:4010',
      '/auth': 'http://localhost:4010',
    },
  },
})
