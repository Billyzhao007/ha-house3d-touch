import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  // 5199 by default; PORT overrides it when that one is taken.
  server: { port: Number(process.env.PORT) || 5199, strictPort: true },
  build: {
    target: 'safari17',
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
  },
  // house3d: unit tests of the pure logic (`npm test`), in Node with a few browser globals stubbed
  test: {
    include: ['test/**/*.test.js'],
    environment: 'node',
    setupFiles: ['./test/setup.js'],
    coverage: { provider: 'v8', include: ['src/**/*.js'], reporter: ['text-summary', 'json-summary'] },
  },
});
