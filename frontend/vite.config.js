import { defineConfig } from 'vite';

export default defineConfig({
  server: { proxy: { '/api': 'http://127.0.0.1:8010', '/media': 'http://127.0.0.1:8010' } },
  build: { target: ['es2020', 'safari15'], sourcemap: false },
});
