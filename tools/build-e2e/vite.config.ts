import { defineConfig, mergeConfig } from 'vite';
import app from '../../vite.config.ts';

// Отдельные HTML и каталог только для сборки с функцией webdriver.
export default mergeConfig(app, defineConfig({
  plugins: [{
    name: 'webdriver-editor',
    transformIndexHtml: {
      order: 'pre',
      handler: () => [{ tag: 'script', attrs: { type: 'module', src: '../tools/build-e2e/editor.ts' } }],
    },
  }],
  build: { outDir: '../src-tauri/target-e2e/frontend' },
}));
