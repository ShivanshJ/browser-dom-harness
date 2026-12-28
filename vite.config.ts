import { defineConfig } from 'vite';
import { liveBrowserPlugin } from './scripts/live-browser-plugin.mjs';

export default defineConfig({
  root: 'demo',
  plugins: [liveBrowserPlugin()],
  build: {
    outDir: '../dist-demo',
    emptyOutDir: true,
  },
});
