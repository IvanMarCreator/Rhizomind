import { defineConfig, mergeConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import app from '../../vite.config.ts';

// Отдельные HTML и каталог только для сборки с функцией webdriver.
export default mergeConfig(app, defineConfig({
  plugins: [{
    name: 'webdriver-relink-profile',
    enforce: 'pre',
    resolveId(id, importer) {
      if ((id === './core.ts' && importer?.endsWith('/src/api/commands.ts')) ||
          (id === './events.ts' && importer?.endsWith('/src/api/index.ts'))) {
        return fileURLToPath(new URL('./relink-transport.ts', import.meta.url));
      }
    },
  }, {
    name: 'webdriver-editor',
    transformIndexHtml: {
      order: 'pre',
      handler: () => [{ tag: 'script', attrs: { type: 'module', src: '../tools/build-e2e/editor.ts' } }],
    },
  }],
  build: { outDir: '../src-tauri/target-e2e/frontend' },
}));
