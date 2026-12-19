import path from 'node:path';
import { defineConfig } from 'vite';
import { graphBuildOptions } from './build.ts';

export default defineConfig(({ mode }) => ({
  root: path.join(import.meta.dirname, 'ui'),
  base: './',
  publicDir: false,
  envDir: false,
  build: {
    outDir: path.join(graphBuildOptions(mode === 'graph-e2e').targetDir, 'frontend'),
    emptyOutDir: true,
    target: ['chrome120', 'safari16'],
    modulePreload: { polyfill: false },
    sourcemap: false,
  },
}));
