import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// The main dashboard, served by nginx at /. The new screens are a preview at
// /new/ on the same origin, so the sign-in cookie is shared between them.
export default defineConfig({
  base: '/',
  plugins: [react()],
  build: {
    chunkSizeWarningLimit: 350,
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (id.includes('react-router') || id.includes('@remix-run')) return 'router'
          if (id.includes('@tanstack')) return 'query'
          if (id.includes('react-hook-form') || id.includes('/zod/')) return 'forms'
          if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) return 'react-core'
          return 'vendor'
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: false,
    // These suites exercise lazy route loading and share process-wide browser
    // stubs. Serial files keep CI timing deterministic as the control surface grows.
    fileParallelism: false,
    exclude: ['tests/e2e/**', 'node_modules/**', 'dist/**'],
  },
  server: {
    proxy: {
      '/api': 'http://localhost:8096',
      '/events': 'http://localhost:8096',
      '/health': 'http://localhost:8096',
    },
  },
})
