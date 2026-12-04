// Одноразовая диагностика. Ветку не включают в выпуск.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { applicationPath, startApp } from '../../tests/e2e/driver.ts';
import { openFromTree, showView } from '../../tests/e2e/kt1.ts';
import { atParagraphEnd, middleParagraphs } from '../../tests/perf/middle-caret.ts';
import { activeBacklink, armProbe, collectProbe, finishProbe, type ProbeRecord } from '../../tests/perf/probe.ts';
import { median, percentile } from '../../tests/perf/stats.ts';
import { LONG_TITLE, prepareVault, removeVault } from '../../tests/perf/vault.ts';
import { BLOCKS, INTERVALS_MS, KEYS, paired, type Arm } from './plan.ts';

const output = path.resolve('test-results/typing-pair');
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const emit = (file: string, value: unknown) => writeFileSync(path.join(output, file), JSON.stringify(value, null, 2));
const toolsDir = path.resolve(process.env.PAIR_BINARIES ?? 'test-results/typing-bin');
const bridge = 'tools/build-e2e';
const geometryTarget = 360;
const positions = ['конец', 'начало', 'середина'] as const;
type Position = typeof positions[number];

function fingerprint(root: string): string {
  const hash = createHash('sha256');
  const scan = (relative: string) => {
    for (const name of readdirSync(path.join(root, relative), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const child = path.posix.join(relative, name.name);
      if (name.isDirectory()) scan(child);
      else {
        hash.update(child).update('\0').update(sha(readFileSync(path.join(root, child)))).update('\n');
      }
    }
  };
  scan('');
  return hash.digest('hex');
}

async function layout(browser: WebdriverIO.Browser) {
  return browser.execute(async (width) => {
    const editor = document.querySelector<HTMLElement>('.cm-editor');
    const content = editor?.querySelector<HTMLElement>('.cm-content');
    if (!editor || !content) throw new Error('Нет редактора');
    // Обе версии: тот же реальный редактор в режиме живого предпросмотра.
    // Меняется только ширина колонки, до включения таймера.
    editor.style.maxWidth = width + 'px';
    await document.fonts.ready;
    for (let i = 0; i < 3; i++) await new Promise<void>((done) => requestAnimationFrame(() => done()));
    let scroller: HTMLElement | null = content.parentElement;
    while (scroller && !(/auto|scroll/.test(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight)) scroller = scroller.parentElement;
    if (!scroller) throw new Error('Нет области прокрутки');
    const style = getComputedStyle(content);
    const frame: number[] = [];
    for (let i = 0; i < 10; i++) frame.push(await new Promise<number>((resolve) => requestAnimationFrame(resolve)));
    const mode = document.querySelector('[role="radiogroup"] [role="radio"][aria-checked="true"]')?.getAttribute('aria-label');
    return { geometry: { width: content.getBoundingClientRect().width, viewportHeight: scroller.clientHeight, mode,
      windowWidth: innerWidth, windowHeight: innerHeight, dpr: devicePixelRatio, font: style.fontFamily,
      fontSize: style.fontSize, lineHeight: style.lineHeight }, userAgent: navigator.userAgent,
      frameMs: frame.slice(1).map((t, i) => t - (frame[i] ?? t)) };
  }, geometryTarget);
}

async function place(browser: WebdriverIO.Browser, where: Position, source: ReturnType<typeof middleParagraphs>): Promise<string | null> {
  await browser.execute(() => document.querySelector<HTMLElement>('.cm-content[contenteditable="true"]')?.focus({ preventScroll: true }));
  let text: string | null = null;
  if (where === 'середина') {
    text = await browser.execute((locations) => window.__rzPerfSelectMiddle(locations), source);
    const selected = text;
    await browser.waitUntil(() => browser.execute(atParagraphEnd, selected), { timeout: 5000 });
    await browser.keys('End');
    assert(await browser.execute(atParagraphEnd, selected));
  } else await browser.keys(['Control', where === 'начало' ? 'Home' : 'End']);
  assert(await browser.execute(() => document.activeElement?.matches('.cm-content[contenteditable="true"]')));
  return text;
}

let commonCorpus: string | undefined;
let commonGeometry: Awaited<ReturnType<typeof layout>>['geometry'] | undefined;
async function sample(block: number, arm: Arm) {
  const vault = prepareVault();
  try {
    const corpus = fingerprint(vault.root);
    commonCorpus ??= corpus;
    assert.equal(corpus, commonCorpus, 'Состав или байты хранилища изменились');
    const source = vault.fixture.hub;
    const file = path.join(vault.root, source + '.md');
    const longFile = path.join(vault.root, LONG_TITLE + '.md');
    const hub = readFileSync(file);
    const linked = Buffer.concat([hub, Buffer.from('\n[[' + LONG_TITLE + ']]\n')]);
    let expected = readFileSync(longFile, 'utf8');
    const initialLong = sha(Buffer.from(expected));
    const targets = middleParagraphs(expected);
    const executable = path.join(toolsDir, arm === 'A' ? 'reference.exe' : 'candidate.exe');
    const exeHash = sha(readFileSync(executable));
    const launch = applicationPath('webdriver');
    mkdirSync(path.dirname(launch), { recursive: true });
    copyFileSync(executable, launch);
    assert.equal(sha(readFileSync(launch)), exeHash);
    const session = await startApp({ vault: vault.root });
    const b = session.browser;
    try {
      await openFromTree(b, LONG_TITLE);
      const state = () => b.execute(activeBacklink, LONG_TITLE, source);
      if (arm !== 'A') {
        await showView(b, 'Обратные ссылки');
        await b.waitUntil(async () => await state() === 'absent', { timeout: 120_000 });
      }
      const environment = await layout(b);
      assert.equal(environment.geometry.width, geometryTarget, 'Фактическая ширина ввода');
      assert.equal(environment.geometry.mode, 'Живой предпросмотр');
      commonGeometry ??= environment.geometry;
      assert.deepEqual(environment.geometry, commonGeometry, 'Окна или шрифт различаются');
      const all: number[] = [];
      const raw: object[] = [];
      const evidence = { block, arm, corpus, exeHash, initialLong, environment, raw };
      const save = () => emit('block-' + block + '-' + arm + '.json', evidence);
      save();
      for (const [p, where] of positions.entries()) {
        const selected = await place(b, where, targets);
        const original = expected;
        let at = where === 'начало' ? 0 : expected.length;
        if (selected !== null) {
          const line = expected.indexOf(selected);
          assert(line >= 0 && expected.lastIndexOf(selected) === line);
          at = line + selected.length;
        }
        expected = original.slice(0, at) + KEYS + original.slice(at);
        const was = p % 2 === 1 ? 'present' : 'absent';
        const next = p % 2 === 1 ? 'absent' : 'present';
        if (arm !== 'A') assert.equal(await state(), arm === 'B' ? was : 'absent');
        await armProbe(b, 'editor');
        const states = [];
        const sentMs = [];
        let due = performance.now();
        const began = due;
        for (const [i, key] of [...KEYS].entries()) {
          if (i) await pause(Math.max(0, due - performance.now()));
          sentMs.push(performance.now() - began);
          await b.keys(key);
          await collectProbe(b, i + 1);
          if (i === 0 && arm !== 'C') writeFileSync(file, next === 'present' ? linked : hub);
          states.push(await state()); // Тот же отдельный запрос между клавишами у всех трёх условий.
          due += INTERVALS_MS[i] ?? 0;
        }
        const records = await b.execute(() => (window as unknown as { __rzPerfProbe: { records: ProbeRecord[] } }).__rzPerfProbe.records);
        const extras = await finishProbe(b);
        assert.equal(records.map((item) => item.key).join(''), KEYS);
        const timings = records.map((item) => {
          assert(item.changed !== null && item.paint !== null, 'Нет отметок DOM/кадра');
          return { key: item.key, down: item.down, changed: item.changed, paint: item.paint,
            inputToDomMs: item.changed - item.down, domToFrameMs: item.paint - item.changed, totalMs: item.paint - item.down };
        });
        all.push(...timings.map((t) => t.totalMs));
        raw.push({ where, selected, sentMs, states, timings, extras,
          interKeyMs: timings.slice(1).map((record, i) => record.down - (timings[i]?.down ?? record.down)) });
        save();
        if (arm === 'B') {
          const observed = states.indexOf(next);
          assert(observed >= 0 && observed < KEYS.length - 1 && states.at(-1) === next, 'Обновление панели должно произойти между реально отправленными клавишами: ' + JSON.stringify(states));
        }
        if (arm === 'C') assert(states.every((s) => s === 'absent'));
        assert(readFileSync(file).equals(arm !== 'C' && next === 'present' ? linked : hub));
      }
      await openFromTree(b, source);
      await b.waitUntil(() => readFileSync(longFile, 'utf8') === expected, { timeout: 10_000, timeoutMsg: 'Проверка всех набранных байтов на диске' });
      assert.equal(all.length, 60);
      const p95 = percentile(all, 95);
      console.log(`[пара] блок ${block}, ${arm}: 60 одиночных, p95 ${p95.toFixed(1)} мс`);
      return p95;
    } finally { await session.stop(); }
  } finally { removeVault(vault); }
}

if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('Запуск только в отдельном Windows job GitHub Actions');
mkdirSync(output, { recursive: true });
const blocks: Record<Arm, number>[] = [];
const context = { started: new Date().toISOString(), host: os.hostname(), cpu: os.cpus()[0]?.model, cores: os.cpus().length,
  memoryBytes: os.totalmem(), osRelease: os.release(), image: process.env.ImageOS, imageVersion: process.env.ImageVersion,
  reference: process.env.PAIR_REFERENCE, candidate: process.env.PAIR_CANDIDATE, diagnostic: process.env.GITHUB_SHA,
  seed: 1, notes: 10_000, bridge, order: BLOCKS, positions, keys: KEYS, intervalsMs: INTERVALS_MS, geometryTarget };
emit('context.json', context);
try {
  for (const [i, order] of BLOCKS.entries()) {
    const completed: Partial<Record<Arm, number>> = {};
    for (const arm of order) completed[arm] = await sample(i + 1, arm);
    assert(completed.A !== undefined && completed.B !== undefined && completed.C !== undefined);
    blocks.push({ A: completed.A, B: completed.B, C: completed.C });
  }
  const medians = Object.fromEntries((['A', 'B', 'C'] as const).map((arm) => [arm, median(blocks.map((b) => b[arm]))]));
  const summary = { complete: true, blocks, medians, activeVs01: paired(blocks, 'B', 'A'), activeVsQuiet: paired(blocks, 'B', 'C'), ended: new Date().toISOString() };
  emit('summary.json', summary);
  const rows = blocks.map((b, i) => '| ' + (i + 1) + ' | ' + BLOCKS[i]?.join(' → ') + ' | ' +
    [b.A, b.B, b.C, b.B - b.A, b.B - b.C].map((n) => n.toFixed(2)).join(' | ') + ' |');
  writeFileSync(path.join(output, 'summary.md'), [
    '# Парное сравнение реального ввода', '',
    'A — 0.1 с внешней правкой. B — 0.2 с подтверждённым обновлением индекса. C — 0.2 с открытой панелью в покое.', '',
    'Один Windows-раннер, 10 000 заметок, 5 000 строк, 60 одиночных клавиш на условие в блоке. В таблице p95 в мс.', '',
    '| Блок | Порядок | A | B | C | B − A | B − C |', '|---:|---|---:|---:|---:|---:|---:|', ...rows, '',
    'B − A по шести блокам, медиана ' + summary.activeVs01.medianMs.toFixed(2) + ' мс, диапазон ' +
      summary.activeVs01.minMs.toFixed(2) + '…' + summary.activeVs01.maxMs.toFixed(2) + ' мс, положительных разностей ' +
      summary.activeVs01.positive + ' из 6.', '',
    'Геометрия и реальные интервалы клавиш, кадры, команды IPC и подтверждения панели — в block-*.json. ' +
      'Версии, исполняемые файлы и расписание — в builds.json и context.json.', '',
  ].join('\n'));
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  emit('summary.json', { complete: false, blocks, error: String(error), ended: new Date().toISOString() });
  throw error;
}
