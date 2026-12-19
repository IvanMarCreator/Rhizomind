import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { expect, test } from 'vitest';
import { assertGraphBinary, assertResources, checkedManifest, resources } from '../../tools/graph-benchmark/package.ts';
import { makeScene, type Volume } from '../../tools/graph-benchmark/ui/scene.ts';
import { applicationPath, appPids, SCREENSHOT_DIR, startApp, waitForAppExit } from '../e2e/driver.ts';
import { saveScreenshot } from '../e2e/screenshot.ts';

const root = path.resolve(import.meta.dirname, '../..');
type Browser = WebdriverIO.Browser;

function temporaryFolder() {
  const dir = path.join(root, 'scratchpad', 'graph04-tools');
  mkdirSync(dir, { recursive: true });
  return mkdtempSync(path.join(dir, 'window-'));
}

test('graphUsesIsolatedExecutable', () => {
  const profile = temporaryFolder();
  const previous = process.env.CARGO_TARGET_DIR;
  try {
    process.env.CARGO_TARGET_DIR = profile;
    const exe = process.platform === 'win32' ? 'rhizomind.exe' : 'rhizomind';
    const target = (name: string) => path.join(root, 'src-tauri', name, 'release', exe);
    expect(applicationPath('webdriver', 'graph')).toBe(target('target-graph-e2e'));
    expect(applicationPath('release', 'graph')).toBe(target('target-graph'));
    expect(applicationPath()).toBe(target('target-e2e'));
    expect(applicationPath('release')).toBe(path.join(profile, 'release', exe));
    expect(readdirSync(profile)).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.CARGO_TARGET_DIR;
    else process.env.CARGO_TARGET_DIR = previous;
    rmSync(profile, { recursive: true });
  }
});

async function state(b: Browser) {
  return b.execute(() => {
    const app = document.querySelector<HTMLElement>('#app')?.dataset;
    const stage = document.querySelector<HTMLElement>('#stage')?.dataset;
    return {
      state: app?.state, volume: Number(app?.volume), theme: app?.theme, phase: app?.phase,
      variant: stage?.variant, nodes: Number(stage?.nodes), edges: Number(stage?.edges),
      frame: Number(stage?.frame), zoom: Number(stage?.zoom), selected: stage?.selected,
      disabledB: document.querySelector<HTMLButtonElement>('#variant-B')?.disabled,
      errors: document.getElementById('problems')?.textContent ?? '',
      canvases: document.querySelectorAll('#stage canvas').length,
    };
  });
}

async function click(b: Browser, selector: string) {
  await b.execute((name) => {
    const button = document.querySelector<HTMLButtonElement>(name);
    if (!button || button.disabled || button.hidden) throw new Error('Нет доступной кнопки ' + name);
    button.click();
  }, selector);
}

// Привилегированные имена пропускаются фильтром isolation. Нужен ответ
// ядра об отказе именно этой команде. Данные ответа не покидают окно.
function probeCommand(cmd: string) {
  const api = (window as unknown as {
    __TAURI_INTERNALS__: { invoke(name: string): Promise<unknown> };
  }).__TAURI_INTERNALS__;
  const marker = document.documentElement.dataset;
  marker.command = 'pending';
  void api.invoke(cmd).then(
    () => { marker.command = 'allowed'; },
    (reason: unknown) => {
      // Tauri 2.12.5, webview/mod.rs, отказ в release до вызова обработчика.
      marker.command = reason === `Command ${cmd} not allowed by ACL` ? 'denied' : 'unexpected';
    },
  );
}

test('graphCommands принимает только точный отказ ACL запрошенной команды', async () => {
  async function probe(cmd: string, reason: unknown) {
    const dataset: Record<string, string> = {};
    // WebDriver передаёт в окно только исходный текст функции без замыкания.
    runInNewContext(`(${probeCommand.toString()})(cmd)`, {
      cmd, document: { documentElement: { dataset } },
      window: { __TAURI_INTERNALS__: { invoke: () => Promise.reject(reason) } },
    });
    await Promise.resolve();
    return dataset.command;
  }
  for (const cmd of ['vault_list', 'clipboard_read_text']) {
    expect(await probe(cmd, `Command ${cmd} not allowed by ACL`)).toBe('denied');
  }
  for (const reason of [
    'Command vault_list_extra not allowed by ACL', 'vault_list: file not found',
    'Command vault_list not found', 'Command clipboard_read_text not allowed by ACL',
    'Command vault_list not allowed by ACL extra', ['Command vault_list not allowed by ACL'],
  ]) {
    expect.soft(await probe('vault_list', reason)).toBe('unexpected');
  }
});

async function checkCommands(b: Browser) {
  const isolationHeight = await b.execute(() =>
    document.querySelector('iframe#__tauri_isolation__')?.getBoundingClientRect().height);
  expect(isolationHeight).toBe(0);
  for (const command of ['vault_list', 'clipboard_read_text']) {
    await b.execute(probeCommand, command);
    const result = () => b.execute(() => document.documentElement.dataset.command);
    await b.waitUntil(async () => await result() !== 'pending', { timeout: 10_000, interval: 100 });
    expect(await result(), command).toBe('denied');
  }
}

test('graphFrameReady ждёт нужного кадра в каждой теме и проверяет подсветку и пустую выдачу', () => {
  const current = { state: 'complete', frame: 3, theme: 'dark', variant: 'A', selected: '0', canvases: 2, nodes: 10000, edges: 39001 };
  const ready = (s: typeof current, selected: string) => frameReady(s, 'dark', 'A', 3, selected, 10000, 39001);
  expect(ready(current, '0')).toBe(true);
  expect(ready({ ...current, frame: 2 }, '0')).toBe(false);
  expect(ready({ ...current, theme: 'light' }, '0')).toBe(false);
  expect(ready({ ...current, state: 'running' }, '0')).toBe(false);
  expect(ready(current, '')).toBe(false);
  const cleared = { ...current, selected: '' };
  expect(ready(cleared, '')).toBe(true);
  expect(frameReady(cleared, 'dark', 'A', 3, '', 0, 0)).toBe(false);
  expect(frameReady({ ...cleared, nodes: 0, edges: 0 }, 'dark', 'A', 3, '', 0, 0)).toBe(true);
});

async function pictures(b: Browser, name: string, variant: 'A' | 'B') {
  await b.execute(() => document.getElementById('stage')?.scrollIntoView({ block: 'center' }));
  const { nodes, edges } = await state(b);
  for (const theme of ['light', 'dark']) {
    const before = await state(b);
    const toggle = before.theme !== theme;
    if (toggle) await click(b, '#theme');
    await b.waitUntil(async () => {
      const s = await state(b);
      return s.theme === theme && s.variant === variant && s.canvases === 2 &&
        s.frame >= before.frame + Number(toggle) && (s.state === 'idle' || s.state === 'complete');
    }, { timeout: 10_000, interval: 100 });
    async function capture(label: string, selected: string, minFrame: number) {
      const ready = async () => frameReady(await state(b), theme, variant, minFrame, selected, nodes, edges);
      await b.waitUntil(ready, { timeout: 10_000, interval: 100 });
      // Дождаться показа нового кадра, включая слой подписей.
      await b.execute(() => new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      }));
      expect(await ready()).toBe(true);
      await saveScreenshot(b, path.join('graph', [label, variant, theme].join('-')));
    }

    const painted = await state(b);
    if (nodes === 0) {
      expect(edges).toBe(0);
      await capture(name + '-empty', '', painted.frame);
      continue;
    }
    // После смены темы наведение может быть сброшено. Центр сцены — узел 0.
    // В плотной сетке округление WebDriver до целого пикселя выбирает соседа.
    if (painted.selected !== '0') {
      await b.execute(() => {
        const stage = document.getElementById('stage');
        if (!stage) throw new Error('Нет сцены');
        const rect = stage.getBoundingClientRect();
        stage.dispatchEvent(Object.assign(new Event('pointermove'), {
          clientX: rect.left + Math.round(rect.width) / 2, clientY: rect.top + Math.round(rect.height) / 2, buttons: 0,
        }));
      });
    }
    await capture(name + '-highlight', '0', painted.frame + Number(painted.selected !== '0'));
    const highlighted = await state(b);
    await b.execute(() => document.getElementById('stage')?.dispatchEvent(new PointerEvent('pointerleave')));
    await capture(name + '-cleared', '', highlighted.frame + 1);
  }
}

function frameReady(
  current: Pick<Awaited<ReturnType<typeof state>>, 'state' | 'theme' | 'variant' | 'frame' | 'canvases' | 'selected' | 'nodes' | 'edges'>,
  theme: string, variant: string, minFrame: number, selected: string, nodes: number, edges: number,
) {
  return (current.state === 'idle' || current.state === 'complete') && current.theme === theme &&
    current.variant === variant && current.frame >= minFrame && current.canvases === 2 &&
    current.selected === selected && current.nodes === nodes && current.edges === edges;
}

async function movements(b: Browser) {
  // WebdriverIO scrollIntoView посылает событие колеса и меняет масштаб графа.
  await b.execute(() => document.getElementById('stage')?.scrollIntoView({ block: 'center' }));
  const origin = await b.execute(() => {
    const rect = document.querySelector('#stage')?.getBoundingClientRect();
    if (!rect) throw new Error('Нет сцены');
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  });
  const { x, y } = origin;
  await b.action('pointer').move({ x: 1, y: 1 }).move({ x, y }).perform();
  expect(await state(b)).toMatchObject({ zoom: 1, selected: '0' });
  await b.action('pointer').move({ x, y }).down().move({ x: x + 40, y }).up().perform();
  expect((await state(b)).selected).toBe('0');
  await b.action('pointer').move({ x, y }).perform();
  expect((await state(b)).selected).toBe('');
  await b.action('pointer').move({ x: x + 40, y }).perform();
  expect((await state(b)).selected).toBe('0');
  await b.execute(({ x, y }) => {
    const target = document.querySelector('#stage');
    target?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    target?.dispatchEvent(new WheelEvent('wheel', {
      deltaY: -120, clientX: x, clientY: y, cancelable: true, bubbles: true,
    }));
  }, origin);
  expect((await state(b)).zoom).toBeGreaterThan(1);
  await b.action('pointer').move({ x: 1, y: 1 }).perform();
  await click(b, '#reset-view');
  expect(await state(b)).toMatchObject({ zoom: 1, selected: '' });
}

async function compare(b: Browser, volume: Volume) {
  await click(b, volume === 10000 ? '#compare' : '#continue');
  expect(await state(b)).toMatchObject({ volume, state: 'running' });
  // Короткими запросами читаем только состояние. На каждую серию до 10 минут.
  await b.waitUntil(async () => await b.execute(() => document.getElementById('app')?.dataset.state !== 'running'),
    { timeout: 600_000, interval: 500, timeoutMsg: 'Превышен предел серии ' + volume });
  const result = await state(b);
  expect(result).toMatchObject({ volume, state: 'complete', phase: 'manual', variant: 'A', nodes: volume });
  const report = '#report-' + volume;
  const graph = makeScene(volume);
  for (const variant of ['A', 'B'] as const) {
    const rows = report + ' tbody tr[data-variant=' + variant + ']';
    if (variant === 'B' && result.disabledB) {
      expect(result.errors).toContain('WebGL 2 недоступен');
      expect(await b.$$(rows + '[data-result=failed]')).toHaveLength(1);
      console.warn('WebGL 2 недоступен, для ' + volume + ' выполнен сценарий отказа Б');
      continue;
    }
    expect(await b.$$(rows + '[data-phase=timed][data-result=ok]')).toHaveLength(5);
    for (const phase of ['warmup', 'audit']) {
      expect(await b.$$(rows + '[data-phase=' + phase + '][data-result=ok]')).toHaveLength(1);
    }
    await click(b, '#variant-' + variant);
    for (const filter of ['tag', 'attachment', 'isolated', 'search', 'empty', 'all'] as const) {
      await click(b, '[data-filter=' + filter + ']');
      const { nodes, edges } = graph.masks[filter];
      expect(await state(b)).toMatchObject({ variant, selected: '', nodes: nodes.length, edges: edges.length / 2 });
      if (filter === 'empty') await pictures(b, String(volume), variant);
    }
    await pictures(b, String(volume), variant);
  }
  expect(await b.$$(report + ' tfoot tr')).toHaveLength(2);
}

test('graphWindow — от контрольной сцены до обеих сводок', async () => {
  rmSync(checkedManifest, { force: true });
  const exe = applicationPath('webdriver', 'graph');
  const checkedBinary = () => {
    const binary = readFileSync(exe);
    assertGraphBinary(binary, true);
    return process.platform === 'win32' ? binary : undefined;
  };
  const manifest = resources(undefined, undefined, checkedBinary());
  mkdirSync(path.join(SCREENSHOT_DIR, 'graph'), { recursive: true });
  const temp = temporaryFolder();
  const profile = path.join(temp, 'profile');
  const vault = path.join(temp, 'ignored');
  mkdirSync(profile);
  mkdirSync(vault);
  const note = path.join(vault, 'ignore-me.md');
  writeFileSync(note, 'synthetic');
  try {
    const session = await startApp({ application: 'graph', args: [note], vault, profile });
    const b = session.browser;
    try {
      await b.waitUntil(async () => (await state(b)).frame > 0, { timeout: 20_000 });
      expect(await b.getWindowHandles()).toHaveLength(1);
      expect(appPids('graph')).toHaveLength(1);
      expect(await state(b)).toMatchObject({ state: 'idle', variant: 'A', nodes: 4, edges: 3, canvases: 2 });
      await checkCommands(b);
      for (const variant of ['A', 'B'] as const) {
        await click(b, '#variant-' + variant);
        const sample = await state(b);
        if (variant === 'B' && sample.disabledB) {
          expect(sample.errors).toContain('WebGL 2 недоступен');
          break;
        }
        await movements(b);
        await pictures(b, 'control', variant);
      }

      // Нативная навигация, включая стандартное действие кнопки по Enter.
      await b.execute(() => document.getElementById('stage')?.focus());
      await b.keys('Tab');
      expect(await b.execute(() => document.activeElement?.id)).toBe('compare');
      await b.keys('Enter');
      expect((await state(b)).state).toBe('running');
      expect(await b.execute(() => document.activeElement?.id)).toBe('stop');
      await b.keys('Escape');
      expect((await state(b)).state).toBe('cancelled');

      await click(b, '#compare');
      await b.execute(() => window.dispatchEvent(new Event('blur')));
      expect((await state(b)).state).toBe('interrupted');
      await b.execute(() => window.dispatchEvent(new Event('focus')));
      await click(b, '#resume');
      expect((await state(b)).state).toBe('running');
      await click(b, '#stop');
      expect((await state(b)).state).toBe('cancelled');
      await click(b, '#compare');
      await click(b, '#theme');
      expect((await state(b)).state).toBe('reset');
      await compare(b, 10000);
      const first = await b.$('#report-10000').getText();
      await compare(b, 50000);
      expect(await b.$('#report-10000').getText()).toBe(first);
      expect(await b.getWindowHandles()).toHaveLength(1);

      // Имитируем отказ создания WebGL только в тестовой сессии и после замеров.
      if (!(await state(b)).disabledB) {
        await click(b, '#variant-A');
        await b.execute(() => {
          const proto = HTMLCanvasElement.prototype;
          const original = proto.getContext;
          proto.getContext = new Proxy(original, {
            apply(fn, target, args) {
              if (args[0] !== 'webgl2') return Reflect.apply(fn, target, args);
              proto.getContext = original;
              return null;
            },
          });
        });
        await click(b, '#variant-B');
        expect(await state(b)).toMatchObject({ disabledB: true, variant: 'B', canvases: 0 });
        expect((await state(b)).errors).toContain('WebGL 2 недоступен');
        await click(b, '#variant-A');
        expect(await state(b)).toMatchObject({ variant: 'A', nodes: 50000, canvases: 2 });
        expect(await b.$$('#report-50000 tr[data-variant=A][data-phase=timed][data-result=ok]')).toHaveLength(5);
      }
    } finally {
      await session.stop();
    }
    expect(await waitForAppExit(30_000, 'graph')).toBeGreaterThanOrEqual(0);
    expect(readdirSync(profile)).toEqual([]);
    expect(readdirSync(vault)).toEqual(['ignore-me.md']);
    expect(readFileSync(note, 'utf8')).toBe('synthetic');
    assertResources(manifest, undefined, undefined, checkedBinary());
    writeFileSync(checkedManifest, manifest);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 1_400_000);
