import { defineConfig } from 'vite';

export default defineConfig({
  assetsInclude: ['**/*.bin'],
  base: process.env.GITHUB_PAGES === 'true' ? '/home-roads/' : '/',
  server: {
    port: 5173,
    host: true,
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
});
