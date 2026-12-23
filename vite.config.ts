import { defineConfig } from 'vite';
import { viteStravaApiPlugin } from './src/server/viteStravaApiPlugin';

export default defineConfig({
  assetsInclude: ['**/*.bin'],
  base: process.env.GITHUB_PAGES === 'true' ? '/home-roads/' : '/',
  plugins: [viteStravaApiPlugin()],
  server: {
    port: 5173,
    host: true,
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
});
