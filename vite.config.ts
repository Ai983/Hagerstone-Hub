import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// Every build gets an id. It is baked into the app and also written to
// /version.json, so an open Hub tab can notice that a newer build is live and
// offer "Refresh" (see src/chat/lib/version.ts).
const buildId = new Date().toISOString()
function versionFile(): Plugin {
  return {
    name: 'hub-version-file',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ id: buildId }) })
    },
  }
}

export default defineConfig({
  plugins: [react(), versionFile()],
  define: { __HUB_BUILD_ID__: JSON.stringify(buildId) },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
