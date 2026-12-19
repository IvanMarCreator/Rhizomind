import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { inflateSync } from 'node:zlib';
import { expect, test, vi } from 'vitest';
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

type Stage = { left: number; top: number; right: number; bottom: number };

test('graphFramePixels отклоняет прошлый слой графа при готовых счётчиках и смене темы', () => {
  // PNG 4×1. Холст занимает два средних пикселя. Цвета по краям относятся к интерфейсу.
  const stage = { left: 0.25, top: 0, right: 0.75, bottom: 1 };
  const cleared = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAABCAIAAAB2XpiaAAAAFUlEQVR4nGPY78Dx6/efpJLu/Q4cAC0YBmEqWHoWAAAAAElFTkSuQmCC';
  const highlighted = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAABCAIAAAB2XpiaAAAAFUlEQVR4nGNIKun+9fvPfgeOpJJuAC8IBrtOA8RSAAAAAElFTkSuQmCC';
  const light = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAABCAIAAAB2XpiaAAAAFklEQVR4nGPY78Dx6/efX7//7HfgAAA1DwfxoDhF7AAAAABJRU5ErkJggg==';
  const dark = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAABCAIAAAB2XpiaAAAAFUlEQVR4nGP4vyVURFpNRFrt/5ZQAB/2BLsVM8WJAAAAAElFTkSuQmCC';
  const visible = (png: string, theme = 'light') => framePixels(Buffer.from(png, 'base64'), stage, theme);
  expect(visible(cleared)).toBe('cleared');
  expect(visible(highlighted)).toBe('highlight');
  expect(visible(light)).toBe('empty');
  expect(visible(dark)).toBe('wrong');
  expect(visible(dark, 'dark')).toBe('empty');
  expect(visible(light, 'dark')).toBe('wrong');
});

// Смотрим именно PNG WebDriver, не холст и не состояние WebGL.
// Снимки обеих ОС — RGB/RGBA 8 бит без чересстрочной развёртки.
function framePixels(png: Buffer, stage: Stage, theme: string) {
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
  const bytes = png[25] === 2 ? 3 : png[25] === 6 ? 4 : 0;
  if (!w || !h || w * h > 32_000_000 || !bytes || png[24] !== 8 || png[28] !== 0) throw new Error('Формат снимка');
  const chunks: Buffer[] = [];
  for (let i = 8; i < png.length; i += 12 + png.readUInt32BE(i)) {
    if (png.toString('ascii', i + 4, i + 8) === 'IDAT') chunks.push(png.subarray(i + 8, i + 8 + png.readUInt32BE(i)));
  }
  const stride = w * bytes + 1;
  const data = inflateSync(Buffer.concat(chunks), { maxOutputLength: stride * h });
  if (data.length !== stride * h) throw new Error('Неполный снимок');
  const left = Math.ceil(stage.left * w), right = Math.floor(stage.right * w);
  const top = Math.ceil(stage.top * h), bottom = Math.floor(stage.bottom * h);
  if (left < 0 || top < 0 || right > w || bottom > h || right <= left || bottom <= top) return 'wrong';
  const background = theme === 'dark' ? 0x141b26 : 0xfafbfc;
  const accent = theme === 'dark' ? 0xffb455 : 0xbf4008;
  const node = theme === 'dark' ? 0x8d9fb4 : 0x62748b;
  let paper = 0, highlights = 0, nodes = 0;
  for (let y = 0; y < bottom; y++) {
    const start = y * stride, filter = data.readUInt8(start);
    if (filter > 4) throw new Error('Фильтр PNG');
    // Обращаем фильтр строки до правого края сцены, включая предшествующие строки.
    for (let i = start + 1; filter && i <= start + right * bytes; i++) {
      const a = i > start + bytes ? data.readUInt8(i - bytes) : 0;
      const b = y ? data.readUInt8(i - stride) : 0;
      let delta = filter === 1 ? a : filter === 2 ? b : (a + b) >> 1;
      if (filter === 4) {
        const c = y && i > start + bytes ? data.readUInt8(i - stride - bytes) : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        delta = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      data[i] = data.readUInt8(i) + delta;
    }
    if (y < top) continue;
    for (let x = left; x < right; x++) {
      const rgb = data.readUIntBE(start + 1 + x * bytes, 3);
      if (rgb === background) paper++;
      if (rgb === accent) highlights++;
      if (rgb === node) nodes++;
    }
  }
  if (paper === (bottom - top) * (right - left)) return 'empty';
  if (!paper) return 'wrong';
  return highlights ? 'highlight' : nodes ? 'cleared' : 'wrong';
}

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
      await b.execute(() => new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      }));
      expect(await ready()).toBe(true);
      // Два rAF не гарантируют, что слой WebGL уже попал в снимок WebDriver.
      const stage = await b.execute(() => {
        const rect = document.getElementById('stage')?.getBoundingClientRect();
        if (!rect) throw new Error('Нет сцены');
        // Оставить за краем проверки рамку фокуса. PNG может быть в физических пикселях.
        return { left: (rect.left + 6) / innerWidth, right: (rect.right - 6) / innerWidth,
          top: (rect.top + 6) / innerHeight, bottom: (rect.bottom - 6) / innerHeight };
      });
      const expected = nodes === 0 ? 'empty' : selected === '0' ? 'highlight' : 'cleared';
      const file = path.join('graph', [label, variant, theme].join('-'));
      let first: Buffer | undefined, initial = '', last = '', count = 0;
      try {
        await b.waitUntil(async () => {
          // Повторяем только захват. Последний PNG остаётся под штатным именем даже при отказе.
          const png = readFileSync(await saveScreenshot(b, file));
          last = framePixels(png, stage, theme);
          if (++count === 1) { first = png; initial = last; }
          return last === expected;
        }, { timeout: 10_000, interval: 100, timeoutMsg: 'Слой графа не обновился' });
      } catch (error) {
        if (first) writeFileSync(path.join(SCREENSHOT_DIR, file + '-first-' + process.platform + '.png'), first);
        throw error;
      } finally {
        if (count > 1 || last !== expected) console.warn('Кадры графа', { label, variant, theme, count, initial, last });
      }
      expect(await ready()).toBe(true);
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

test('graphResume ждёт возвращения фокуса и повторяет пару один раз на прерывание', async () => {
  const samples = ['running', 'blur', 'hidden', 'disabled', 'hidden-button', 'interrupted', 'interrupted',
    'running', 'interrupted', 'running', 'complete'];
  const clicks: number[] = [];
  let index = 0;
  const b = {
    async waitUntil(check: () => Promise<boolean>, options: { timeout: number; interval: number }) {
      expect(options).toMatchObject({ timeout: 600_000, interval: 500 });
      while (index < samples.length) {
        if (await check()) return;
        index++;
      }
      throw new Error('Серия не завершена');
    },
    execute(fn: () => unknown, arg: unknown) {
      const sample = samples[index];
      const app = { dataset: { volume: '50000', state: sample === 'running' || sample === 'complete' ? sample : 'interrupted' } };
      const resume = { hidden: sample === 'hidden-button', disabled: sample === 'disabled', click: () => clicks.push(index) };
      const document = {
        hidden: sample === 'hidden', hasFocus: () => sample !== 'blur',
        querySelector: () => null,
        getElementById: (id: string) => id === 'app' ? app : id === 'resume' ? resume : { click() {} },
      };
      return runInNewContext(`(${fn.toString()})(arg)`, { document, arg });
    },
  } as unknown as Browser;
  const resumed = await waitForSeries(b, 50000);
  expect(index).toBe(samples.length - 1);
  expect(clicks).toEqual([5, 8]);
  expect(resumed).toBe(2);
});

test('graphDeadline фиксирует последний этап и задержку, отклоняет позднее завершение', async () => {
  let elapsed = 0;
  let queries = 0;
  const b = {
    async waitUntil(check: () => Promise<boolean>) {
      if (!await check()) await check();
    },
    execute(fn: () => unknown, arg: unknown) {
      // Подготовка до первого опроса тоже входит в десять минут.
      elapsed = [1200, 421000, 600001][queries++] ?? 600001;
      const complete = queries === 3;
      const dataset = { state: complete ? 'complete' : 'running', phase: complete ? 'manual' : 'timed',
        variant: 'B', volume: '50000' };
      const document = {
        hidden: false, hasFocus: () => true, querySelector: () => ({ max: 14, value: complete ? 14 : 7 }),
        getElementById: (id: string) => id === 'app' ? { dataset } : { click() {} },
      };
      return runInNewContext('(' + fn.toString() + ')(arg)', { document, arg });
    },
  } as unknown as Browser;
  const failure = await waitForSeries(b, 50000, () => elapsed).then(() => '', (error: Error) => error.message);
  expect(failure).toContain('Превышен предел серии 50000');
  expect(failure).toContain('время 600001 мс');
  expect(failure).toContain('timed B, позиция 7/14');
  expect(failure).toContain('ответ на 421000 мс');
  expect(failure).toContain('без ответа 179001 мс');
  expect(queries).toBe(3);
});

test('graphDeadline ограничивает зависший первый запрос и не отправляет следующий', async () => {
  vi.useFakeTimers();
  try {
    let finish: () => void = () => undefined;
    let count = 0;
    const b = {
      execute() {
        count++;
        return new Promise<void>((resolve) => { finish = resolve; });
      },
      async waitUntil(test: () => Promise<boolean>) { await test(); },
    } as unknown as Browser;
    const result = waitForSeries(b, 10000).then(() => '', (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(600_000);
    finish();
    expect(await result).toContain('Превышен предел серии 10000');
    expect(count).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

test('graphDeadline отделяет отказ драйвера от тайм-аута и не выводит произвольный текст', async () => {
  for (const failAt of ['start', 'poll', 'wait']) {
    const secret = 'C:/private/source.md';
    const b = {
      async waitUntil(check: () => Promise<boolean>) {
        if (failAt === 'wait') throw new Error(secret);
        await check();
      },
      execute(fn: () => unknown, arg: unknown) {
        if (failAt === 'start' || (arg as { start: boolean }).start === false) throw new Error(secret);
        const document = {
          hidden: false, hasFocus: () => true, querySelector: () => ({ value: 12345678, max: 14 }),
          getElementById: (id: string) => id === 'app'
            ? { dataset: { state: 'running', phase: secret, variant: secret, volume: '10000' } } : { click() {} },
        };
        return runInNewContext('(' + fn.toString() + ')(arg)', { document, arg });
      },
    } as unknown as Browser;
    const failure = await waitForSeries(b, 10000).then(() => '', (error: Error) => error.message);
    expect(failure).toContain('Сбой WebDriver');
    expect(failure).not.toMatch(/private|12345678|Превышен предел/);
  }
});

test('graphDeadline не нажимает просроченные кнопки и не передаёт произвольные поля', () => {
  let clicks = 0;
  const document = {
    hidden: false, hasFocus: () => true, querySelector: () => ({ max: 14, value: 'private' }),
    getElementById: (id: string) => id === 'app' ? {
      dataset: { state: 'interrupted', phase: 'private', variant: 'private', volume: '50000' },
    } : { click() { clicks++; } },
  };
  for (const start of [true, false]) {
    const arg = { start, pending: false, volume: 50000, until: 600000 };
    const result = runInNewContext('(' + sampleSeries.toString() + ')(arg)', { document, arg, Date: { now: () => 600001 } });
    expect(JSON.stringify(result)).not.toContain('private');
  }
  expect(clicks).toBe(0);
});

test('graphDeadline отличает паузу при потере фокуса от работающей сверки', async () => {
  let elapsed = 0;
  const b = {
    async waitUntil(check: () => Promise<boolean>) {
      elapsed = 450000;
      await check();
      elapsed = 600000;
      await check();
    },
    execute(fn: () => unknown, arg: unknown) {
      const dataset = { state: elapsed ? 'interrupted' : 'running', phase: 'audit', variant: 'A', volume: '50000' };
      const document = {
        hidden: false, hasFocus: () => !elapsed, querySelector: () => ({ max: 14, value: 12 }),
        getElementById: (id: string) => id === 'app' ? { dataset } : { click() {} },
      };
      return runInNewContext('(' + fn.toString() + ')(arg)', { document, arg });
    },
  } as unknown as Browser;
  const failure = await waitForSeries(b, 50000, () => elapsed).then(() => '', (error: Error) => error.message);
  expect(failure).toContain('interrupted, audit A, позиция 12/14, blur');
  expect(failure).toContain('изменение на 450000 мс');
  expect(failure).toContain('повторов 0');
});

// Функция уходит в WebDriver без замыканий. Состояние и нажатие читаем
// за один запрос. Никакого текста интерфейса или данных самого графа.
function sampleSeries({ start, pending, volume, until }: {
  start: boolean; pending: boolean; volume: Volume; until: number;
}) {
  const current = () => document.getElementById('app')?.dataset.state ?? '';
  const click = (id: string) => {
    const button = document.getElementById(id) as HTMLButtonElement | null;
    if (!button || button.hidden || button.disabled || Date.now() >= until) return false;
    button.click();
    return true;
  };
  if (start && !click(volume === 10000 ? 'compare' : 'continue')) return null;
  const data = document.getElementById('app')?.dataset;
  if (data?.volume !== String(volume)) return null;
  const state = current();
  const progress = document.querySelector('progress');
  const value = progress?.max === 14 ? progress.value : -1;
  const focus = document.hidden ? 'hidden' : document.hasFocus() ? 'focused' : 'blur';
  const phase = data.phase ?? '';
  const sample = {
    state: ['running', 'interrupted', 'complete', 'invalid', 'cancelled', 'reset'].includes(state) ? state : '?',
    phase: ['prepare', 'warmup', 'timed', 'audit', 'manual', 'control'].includes(phase) ? phase : '?',
    variant: data.variant === 'A' || data.variant === 'B' ? data.variant : '?',
    position: Number.isInteger(value) && value >= 0 && value <= 14 ? value : -1, focus,
  };
  const clicked = !start && state === 'interrupted' && !pending && focus === 'focused' && click('resume');
  return { ...sample, clicked, pending: (pending || clicked) && current() === 'interrupted' };
}

async function waitForSeries(b: Browser, volume: Volume, now = () => performance.now()) {
  const limit = 600_000;
  const started = now();
  const elapsed = () => now() - started;
  let resumed = 0;
  let pending = false;
  let active = true;
  let expired = false;
  let last = 'нет ответа';
  let answered = 0;
  let changed = 0;
  let requests = 0;
  let outcome = 'Сбой WebDriver';
  let complete = false;

  async function poll(start: boolean) {
    const remaining = limit - elapsed();
    if (!active || remaining <= 0) return true;
    requests++;
    try {
      const sample = await b.execute(sampleSeries, { start, pending, volume, until: Date.now() + remaining });
      const at = elapsed();
      if (!active || at > limit) return true;
      if (!sample) {
        outcome = 'Недопустимое состояние серии';
        return true;
      }
      const { state, phase, variant, focus, position } = sample;
      // На стороне Node также допускаем лишь известные значения ответа.
      if (!['running', 'interrupted', 'complete', 'invalid', 'cancelled', 'reset', '?'].includes(state) ||
          !['prepare', 'warmup', 'timed', 'audit', 'manual', 'control', '?'].includes(phase) ||
          !['A', 'B', '?'].includes(variant) || !['hidden', 'focused', 'blur'].includes(focus)) return true;
      // При повторе указатель возвращается, при отказе пропускает вариант.
      // Это позиция в расписании, а не число успешных попыток.
      const index = Number.isInteger(position) && position >= 0 && position <= 14 ? position : '?';
      const label = state + ', ' + phase + ' ' + variant + ', позиция ' + index + '/14, ' + focus;
      if (label !== last) changed = at;
      last = label;
      answered = at;
      if (sample.clicked === true) resumed++;
      pending = sample.pending === true;
      if (state === 'running' || state === 'interrupted') return false;
      complete = !start && state === 'complete';
      if (!complete) outcome = 'Недопустимое состояние серии';
    } catch {
      // Ошибку драйвера не повторяем автоматически после возможного нажатия.
      // Не переносим исходное сообщение или стек в диагностику.
    }
    return true;
  }

  async function run() {
    if (await poll(true) || !active) return;
    await b.waitUntil(() => poll(false), { timeout: limit, interval: 500 });
  }
  // Общий предел включает первый запрос и паузы. waitUntil может принять
  // поздний ответ и не ограничивает первый ещё не завершившийся запрос.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => { expired = true; active = false; resolve(); }, limit);
  });
  try {
    await Promise.race([run(), deadline]);
  } catch {
    complete = false;
  } finally {
    active = false;
    clearTimeout(timer);
  }
  const total = elapsed();
  if (expired || total > limit || (!complete && total >= limit)) outcome = 'Превышен предел серии';
  else if (complete) return resumed;
  const timing = last === 'нет ответа' ? '' : ', изменение на ' + Math.round(changed) + ' мс, ответ на ' +
    Math.round(answered) + ' мс, без ответа ' + Math.round(total - answered) + ' мс';
  const details = last + timing + ', запросов ' + requests + ', повторов ' + resumed;
  throw new Error(outcome + ' ' + volume + ', время ' + Math.round(total) + ' мс, ' + details);
}

type ExceptionRow = {
  result: string | undefined; variant: string | undefined; phase: string | undefined;
  stage: string | undefined; order: string | undefined; status: string | undefined;
  reason: string | undefined; columns: number; span: number | undefined;
};

test('graphResume требует строку прерывания без замеров и не скрывает сбои', () => {
  const partial = { result: 'interrupted', variant: 'A', phase: 'warmup', stage: 'Прогрев', order: '1',
    columns: 5, span: 8, status: 'Прервано · 43/251', reason: 'Окно скрыто или потеряло фокус' };
  const failure = { ...partial, result: 'failed', variant: 'B', order: '2',
    status: 'Ошибка · 0/251', reason: 'WebGL 2 недоступен' };
  expect(validExceptions([partial], 1, false)).toBe(true);
  expect(validExceptions([failure], 0, true)).toBe(true);
  expect(validExceptions([{ ...failure, status: 'Прервано · 251/251' }], 0, true)).toBe(false);
  expect(validExceptions([failure], 0, false)).toBe(false);
  expect(validExceptions([], 1, false)).toBe(false);
  expect(validExceptions([{ ...partial, columns: 12 }], 1, false)).toBe(false);
  expect(validExceptions([{ ...partial, reason: 'Всего 100 мс' }], 1, false)).toBe(false);
  for (const result of ['reset', 'cancelled', 'invalid', 'failed']) {
    expect(validExceptions([partial, { ...partial, result }], 1, false)).toBe(false);
  }
});

test('graphResume связывает прерванные строки по этапу, номеру пары и порядку', () => {
  const first = { result: 'interrupted', variant: 'B', phase: 'timed', stage: 'Пара 2 из 5', order: '1',
    columns: 5, span: 8, status: 'Прервано · 251/251', reason: 'Всего 2000,000 мс' };
  const second = { ...first, variant: 'A', order: '2', status: 'Прервано · 12/251', reason: 'Окно скрыто или потеряло фокус' };
  expect(validExceptions([first, second], 1, false)).toBe(true);
  expect(validExceptions([{ ...first, stage: 'Пара 4 из 5' }, second], 1, false)).toBe(false);
  expect(validExceptions([first, { ...second, phase: 'audit' }], 1, false)).toBe(false);
  expect(validExceptions([first, { ...second, order: '1' }], 1, false)).toBe(false);
  expect(validExceptions([first], 0, false)).toBe(false);
  expect(validExceptions([second], 1, false)).toBe(false);
  const unavailable = { ...first, result: 'failed', status: 'Ошибка · 0/251', reason: 'WebGL 2 недоступен' };
  expect(validExceptions([unavailable, second], 1, true)).toBe(true);
});

function validExceptions(rows: ExceptionRow[], resumed: number, disabledB: boolean) {
  let interruptions = 0;
  let previous: ExceptionRow | undefined;
  let failedB = false;
  for (const row of rows) {
    if (row.columns !== 5 || row.span !== 8 || (row.variant !== 'A' && row.variant !== 'B')) return false;
    const pair = /^Пара ([1-5]) из 5$/.exec(row.stage ?? '');
    const phase = pair ? 'timed' : row.stage === 'Прогрев' ? 'warmup' : row.stage === 'Сверка' ? 'audit' : '';
    if (!phase || row.phase !== phase) return false;
    const first = pair && Number(pair[1]) % 2 === 0 ? 'B' : 'A';
    if (row.order !== (row.variant === first ? '1' : '2')) return false;
    if (row.variant === 'B' && failedB) return false;
    if (row.result === 'failed') {
      if (previous || row.variant !== 'B' || !disabledB || row.status !== 'Ошибка · 0/251' || row.reason !== 'WebGL 2 недоступен') return false;
      failedB = true;
      continue;
    }
    if (row.result !== 'interrupted') return false;
    // У прерванного второго варианта уже завершённая первая строка той же пары исключается из зачёта.
    if (row.status === 'Прервано · 251/251') {
      if (previous || row.order !== '1') return false;
      previous = row;
      continue;
    }
    if (previous) {
      if (row.order !== '2' || row.stage !== previous.stage || row.variant === previous.variant) return false;
    } else if (row.order !== '1' && !failedB) return false;
    const count = /^Прервано · (\d+)\/251$/.exec(row.status ?? '');
    if (!count || Number(count[1]) >= 251 || row.reason !== 'Окно скрыто или потеряло фокус') return false;
    interruptions++;
    previous = undefined;
  }
  return !previous && failedB === disabledB && interruptions === resumed;
}

async function compare(b: Browser, volume: Volume) {
  const resumed = await waitForSeries(b, volume);
  const result = await state(b);
  expect(result).toMatchObject({ volume, state: 'complete', phase: 'manual', variant: 'A', nodes: volume });
  const report = '#report-' + volume;
  const exceptions = await b.execute((selector) => Array.from(
    document.querySelectorAll<HTMLTableRowElement>(selector + ' tbody tr:not([data-result=ok])'),
    (row) => ({
      result: row.dataset.result, variant: row.dataset.variant, phase: row.dataset.phase,
      stage: row.cells[0]?.textContent, order: row.cells[1]?.textContent, status: row.cells[3]?.textContent,
      reason: row.cells[4]?.textContent, columns: row.cells.length, span: row.cells[4]?.colSpan,
    }),
  ), report);
  expect(validExceptions(exceptions, resumed, result.disabledB === true), 'Прерывания и отказы в сводке').toBe(true);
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
