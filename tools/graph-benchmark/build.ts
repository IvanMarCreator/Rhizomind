// Две изолированные сборки Tauri. В обеих подменяем только параметры
// сборки интерфейса. Политика ресурсов, isolation и права остаются штатными.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isGraphBuild, isWebdriverBuild } from '../package-portable/build-kind.ts';

const root = path.resolve(import.meta.dirname, '../..');

export function graphBuildOptions(webdriver: boolean) {
  const target = webdriver ? 'target-graph-e2e' : 'target-graph';
  return {
    targetDir: path.join(root, 'src-tauri', target),
    features: webdriver ? ['graph-benchmark', 'webdriver'] : ['graph-benchmark'],
    build: {
      beforeBuildCommand: webdriver ? 'npm run graph:ui -- --mode graph-e2e' : 'npm run graph:ui',
      frontendDist: `${target}/frontend`,
    },
  };
}

// Дополняет общий сканер. Стенду достаточно системного шрифта, CSS без
// загружаемых ресурсов и самодостаточных строк шейдеров в shaders.ts.
export function checkLocalResources(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      checkLocalResources(file);
      continue;
    }
    if (!entry.isFile() || !/\.(?:html|css|js|ts)$/.test(entry.name)) {
      throw new Error(`Посторонний ресурс стенда: ${file}`);
    }
    const text = readFileSync(file, 'utf8');
    if (entry.name.endsWith('.html') && /<style\b|\bstyle\s*=/i.test(text)) {
      throw new Error(`Все стили должны находиться в проверяемых файлах CSS: ${file}`);
    }
    if (entry.name.endsWith('.css')) {
      const css = text.replace(/\/\*[\s\S]*?\*\//g, '');
      if (/\\|@import|@font-face|(?:url|image|image-set|src)\s*\(/i.test(css)) {
        throw new Error(`Подключение ресурсов CSS запрещено: ${file}`);
      }
    } else {
      if (/\b(?:localStorage|sessionStorage|indexedDB|caches|cookie|clipboard|clipboardData|execCommand|storage)\b/.test(text)) {
        throw new Error(`Обнаружено обращение к хранилищу браузера или буферу: ${file}`);
      }
      if (entry.name === 'shaders.ts' && /#\s*include|\bimport\b|(?:https?|file|ftp):|\/\/[^\s/]+\./i.test(text)) {
        throw new Error(`Шейдеры должны быть локальными: ${file}`);
      }
    }
  }
}

function buildGraph(webdriver: boolean): void {
  const { targetDir, features, build } = graphBuildOptions(webdriver);
  const tauri = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  execFileSync(process.execPath, [
    tauri, 'build', '--no-bundle', '--features', features.join(','), '--config', JSON.stringify({ build }),
  ], { cwd: root, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: targetDir } });
  const exe = path.join(targetDir, 'release', process.platform === 'win32' ? 'rhizomind.exe' : 'rhizomind');
  const binary = readFileSync(exe);
  if (!isGraphBuild(binary) || isWebdriverBuild(binary) !== webdriver) {
    throw new Error(`Метки исполняемого файла не соответствуют сборке: ${exe}`);
  }
  console.log(`${path.relative(root, exe)} — прототип графа, WebDriver: ${webdriver ? 'да' : 'нет'}`);
}

if (import.meta.main) {
  switch (process.argv[2]) {
    case 'standalone': buildGraph(false); break;
    case 'e2e': buildGraph(true); break;
    case 'resources':
      checkLocalResources(path.join(import.meta.dirname, 'ui'));
      for (const webdriver of [false, true]) {
        checkLocalResources(path.join(graphBuildOptions(webdriver).targetDir, 'frontend'));
      }
      console.log('graph:network — CSS и шейдеры локальны, признаков доступа к хранилищу браузера и буферу нет');
      break;
    default: throw new Error('Укажите вариант проверки или сборки: resources, standalone, e2e');
  }
}
