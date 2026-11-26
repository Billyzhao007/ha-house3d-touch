// The live demo (GitHub Pages): the app plus demo.html, a stand-in for Home Assistant with simulated
// devices. The demo page becomes the site's index.html and the app moves to app.html.
//   npm run build:demo   ->  dist-demo/
import { defineConfig } from 'vite';
import { renameSync } from 'node:fs';
import { resolve } from 'node:path';

const out = resolve(__dirname, 'dist-demo');

export default defineConfig({
  base: './', // works at https://<user>.github.io/ha-house3d/ and anywhere else
  build: {
    target: 'safari17',
    outDir: out,
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
    rollupOptions: { input: { app: resolve(__dirname, 'index.html'), demo: resolve(__dirname, 'demo.html') } },
  },
  plugins: [{
    name: 'house3d-demo-pages',
    closeBundle() {
      renameSync(resolve(out, 'index.html'), resolve(out, 'app.html'));
      renameSync(resolve(out, 'demo.html'), resolve(out, 'index.html'));
    },
  }],
});
