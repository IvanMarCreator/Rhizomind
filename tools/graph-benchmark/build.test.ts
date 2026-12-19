import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canPackage } from '../package-portable/build-kind.ts';
import { checkLocalResources, graphBuildOptions } from './build.ts';

const root = path.resolve(import.meta.dirname, '../..');
const scratch = path.join(root, 'scratchpad', 'graph04-tools');

function fixture() {
  mkdirSync(scratch, { recursive: true });
  return mkdtempSync(path.join(scratch, 'build-'));
}

describe('rejectWrongExecutable', () => {
  it.each([
    ['Rhizomind', true, false],
    ['Rhizomind RHIZOMIND_GRAPH_BENCHMARK', false, true],
    ['Rhizomind ТЕСТОВАЯ СБОРКА (webdriver)', false, false],
    ['Rhizomind ТЕСТОВАЯ СБОРКА (webdriver) RHIZOMIND_GRAPH_BENCHMARK', false, false],
  ] as const)('%s', (title, editor, graph) => {
    const target = fixture();
    try {
      const binary = Buffer.from(`MZ\0${title}\0`);
      const name = process.platform === 'win32' ? 'rhizomind.exe' : 'rhizomind';
      mkdirSync(path.join(target, 'release'));
      writeFileSync(path.join(target, 'release', name), binary);
      const check = spawnSync(process.execPath, ['tools/package-portable/check-release-exe.ts'], {
        cwd: root,
        env: { ...process.env, CARGO_TARGET_DIR: target },
      });
      expect(check.status).toBe(editor ? 0 : 1);
      expect(canPackage(binary, 'editor')).toBe(editor);
      expect(canPackage(binary, 'graph')).toBe(graph);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });
});

it('сканер отклоняет копию ресурсов с добавленным сетевым вызовом', () => {
  const copy = fixture();
  try {
    const scan = () => spawnSync(process.execPath, [
      'tools/check-no-network/cli.ts', copy, '--allowlist', 'tools/graph-benchmark/empty.json',
    ], { cwd: root, encoding: 'utf8' });
    copyFileSync(path.join(import.meta.dirname, 'ui', 'index.html'), path.join(copy, 'index.html'));
    writeFileSync(path.join(copy, 'main.js'), 'const size = 10000;');
    expect(scan().status).toBe(0);
    writeFileSync(path.join(copy, 'main.js'), 'fetch(url);');
    const modified = scan();
    expect(modified.status).toBe(1);
    expect(modified.stderr).toContain('fetch');
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}, 30_000);

it.each(['localStorage', 'sessionStorage', 'indexedDB', 'navigator.clipboard', 'document.cookie'])(
  'запрещает доступ к %s из стенда',
  (access) => {
    const copy = fixture();
    try {
      writeFileSync(path.join(copy, 'main.js'), `const secret = ${access};`);
      expect(() => checkLocalResources(copy)).toThrow(/main\.js/);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  },
);

it('стенд и WebDriver не используют каталоги приложения и друг друга', () => {
  const standalone = graphBuildOptions(false);
  const e2e = graphBuildOptions(true);
  expect(standalone.targetDir).toBe(path.join(root, 'src-tauri', 'target-graph'));
  expect(e2e.targetDir).toBe(path.join(root, 'src-tauri', 'target-graph-e2e'));
  expect(standalone.features).toEqual(['graph-benchmark']);
  expect(e2e.features).toEqual(['graph-benchmark', 'webdriver']);
  expect(standalone.build.frontendDist).toBe('target-graph/frontend');
  expect(e2e.build.frontendDist).toBe('target-graph-e2e/frontend');
});

it.each(['<style>@import "other.css"</style>', '<h1 style="background:url(other.png)">Граф</h1>'])(
  'HTML не обходит проверку CSS через встроенный стиль %s',
  (markup) => {
    const copy = fixture();
    try {
      writeFileSync(path.join(copy, 'index.html'), markup);
      expect(() => checkLocalResources(copy)).toThrow(/index\.html/);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  },
);

it('CSS и шейдеры обходятся без подключения ресурсов', () => {
  const copy = fixture();
  try {
    const css = path.join(copy, 'style.css');
    const shader = path.join(copy, 'shaders.ts');
    writeFileSync(css, 'canvas { display: block }');
    writeFileSync(shader, 'export const vertex = "#version 300 es";');
    expect(() => checkLocalResources(copy)).not.toThrow();
    writeFileSync(css, '@import "https://example.invalid";');
    expect(() => checkLocalResources(copy)).toThrow(/style\.css/);
    writeFileSync(css, 'span { background: url(//example.invalid) }');
    expect(() => checkLocalResources(copy)).toThrow(/style\.css/);
    writeFileSync(css, '');
    writeFileSync(shader, '#include "other.glsl"');
    expect(() => checkLocalResources(copy)).toThrow(/shaders\.ts/);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});
