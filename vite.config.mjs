import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const page = (name) => fileURLToPath(new URL(`./src/${name}.html`, import.meta.url));

// Two pages: the desktop app, and the shared workspace that `npm run server` hosts.
export default defineConfig({
  root: 'src',
  base: './',
  plugins: [react()],
  build: { outDir: '../dist', emptyOutDir: true, chunkSizeWarningLimit: 4000, rollupOptions: { input: { index: page('index'), team: page('team') } } },
});
