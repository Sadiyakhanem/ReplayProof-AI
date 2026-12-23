import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true, cors: false,
    fs: { allow: [fileURLToPath(new URL('.', import.meta.url)), fileURLToPath(new URL('../node_modules/', import.meta.url)),
      fileURLToPath(new URL('../showcase/evidence.json', import.meta.url)), fileURLToPath(new URL('../showcase/src/', import.meta.url))] },
    proxy: { '/api': { target: 'http://127.0.0.1:4317', changeOrigin: true } },
  },
  preview: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:4317', changeOrigin: true } },
  },
});
