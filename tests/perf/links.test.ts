// Оконные критерии С2-8.3. Три независимых хранилища дают три холодных и три
// тёплых открытия, а также независимые переименования и переносы. Для каждого
// повтора берём новый root: прежний индекс и результаты правок не переиспользуются.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RESULTS_DIR, startApp } from '../e2e/driver.ts';
import { openFromTree, showView } from '../e2e/kt1.ts';
import { dragRow } from '../e2e/drag-row.ts';
import { readyQuestion, renameShownInTree, type DisplayChange } from './relink-ui.ts';
import { watchRenameWindow } from './relink-phases.ts';
import { descendants, livingInstances, processes, type ProcessInfo } from '../../tools/traces/processes.ts';
import { enterFromManager, openFromManager, type TreeOpen } from './open-window.ts';
import { ms, windowRun, type Measured } from './stats.ts';
import { LONG_TITLE, MOVE_TARGET, prepareVault, removeVault, type PerfVault } from './vault.ts';

const count = Number(process.env.RHIZOMIND_PERF_NOTES ?? 10_000);
if (count !== 10_000 && count !== 50_000) throw new Error('RHIZOMIND_PERF_NOTES: ожидается 10000 или 50000');
const REPEATS = 3;
const profileRename = process.platform === 'win32' && count === 10_000 && process.env.RHIZOMIND_RELINK_PROFILE === '1';
const block = Number(process.env.RHIZOMIND_RELINK_BLOCK ?? 1);
if (profileRename && ![1, 2, 3].includes(block)) throw new Error('Некорректный номер диагностического блока');

const observedProcesses: ProcessInfo[] = [];
function processCounts() {
  const rows = processes();
  const apps = rows.filter((p) => p.Name.toLowerCase() === 'rhizomind.exe');
  const surviving = livingInstances(observedProcesses, rows);
  const seen = new Set(surviving.map((p) => p.ProcessId));
  for (const app of apps) {
    for (const p of [app, ...descendants(app, rows)]) {
      if (!seen.has(p.ProcessId)) {
        seen.add(p.ProcessId);
        observedProcesses.push({ ...p, CommandLine: null });
      }
    }
  }
  return {
    app: apps.length, previouslyObservedAlive: surviving.length, currentTreeSize: seen.size,
    markedWebview: rows.filter((p) => p.Name.toLowerCase() === 'msedgewebview2.exe' &&
      /(?:--webview-exe-name="?rhizomind\.exe\b|rhizomind-webview-\d+-)/i.test(p.CommandLine ?? '')).length,
  };
}
const TAG = 'новыйтегзамера';
const GROUPS = '.backlinks .groups > .group';
const TAG_ROWS = '.tags .list > li[data-key]';
const enforce = process.platform === 'win32' && count === 10_000;
const criteria: [string, string, number, number][] = [
  ['tree.cold', 'Дерево при сборке индекса с нуля', 3000, 6000],
  ['index.warm', 'Готовый индекс после открытия окна с сохранённым индексом', 1000, 4000],
  ['backlinks', 'Открытие узла → 100 групп обратных ссылок', 200, 300],
  ['tags', 'Выбор вида «Теги» → полный список', 100, 200],
  ['save.links', 'Сохранение → новая обратная ссылка', 2000, 2000],
  ['save.tags', 'Сохранение → новый тег', 2000, 2000],
  ['rename', 'Ответ при переименовании узла → уведомление', 2000, 2000],
  ['move', 'Ответ при переносе папки → уведомление (ход выполнения виден)', 15000, 20000],
];
const metrics: Measured[] = criteria.map(([id, title, ms10k, ms50k]) => ({
  id, title, limitMs: count === 50_000 ? ms50k : ms10k, repeatStat: 'max', repeats: [],
}));
const coldOpens: TreeOpen[] = [];
let completedRuns = 0;
function record(id: string, value: number) {
  const metric = metrics.find((m) => m.id === id);
  if (!metric || !Number.isFinite(value) || value < 0) throw new Error(`Некорректный замер ${id}: ${value}`);
  metric.repeats.push([value]);
  console.log(`[perf] ${count} заметок, ${metric.title}: ${Math.round(value)} мс`);
}

async function indexReady(browser: WebdriverIO.Browser): Promise<number> {
  let elapsed = 0;
  await browser.waitUntil(async () => {
    const result = await browser.execute(async () => {
      const api = (window as unknown as { __TAURI_INTERNALS__?: { invoke(cmd: string): Promise<{ state: string }> } }).__TAURI_INTERNALS__;
      const status = await api?.invoke('index_status');
      return { state: status?.state, elapsed: performance.now() };
    });
    elapsed = result.elapsed;
    return result.state === 'ready';
  }, { timeout: 180_000, interval: 25, timeoutMsg: 'индекс не готов' });
  // performance.now() — от начала навигации окна. Опрос даёт верхнюю оценку.
  return elapsed;
}

/** Щелчок и ожидание кадра делаются внутри движка, без задержки опроса WebDriver. */
async function clickToRows(browser: WebdriverIO.Browser, click: string, rows: string, expected: number) {
  return browser.execute(async (click, rows, expected) => {
    const button = document.querySelector<HTMLElement>(click);
    if (!button || document.querySelectorAll(rows).length === expected) throw new Error(`Нет исходного состояния для ${click}`);
    const start = performance.now();
    button.click();
    while (performance.now() - start < 15_000) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (document.querySelectorAll(rows).length === expected) return performance.now() - start;
    }
    throw new Error(`Ожидалось ${expected} строк ${rows}, в панели ${document.querySelectorAll(rows).length}`);
  }, click, rows, expected);
}

/** От времени записи штатным автосохранением до первого наблюдения результата.
 * Момент записи берём с диска, на тех же часах, что Date.now() в тесте. */
async function saved(browser: WebdriverIO.Browser, file: string, addition: string, selector: string, targetRow?: string) {
  expect(await browser.$(selector).isExisting()).toBe(false);
  expect(readFileSync(file, 'utf8')).not.toContain(addition.trim());
  await browser.$('.cm-content').click();
  await browser.keys(['Control', 'End']);
  const beforeEdit = Date.now();
  await browser.execute((text) => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    const editor = document.querySelector('.cm-content');
    if (!editor) throw new Error('Нет редактора заметки');
    editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, addition);
  // Вид обратных ссылок показывает входящие ссылки текущей заметки. Переход
  // с отредактированного источника на цель также запускает штатное сохранение.
  if (targetRow) await browser.$(targetRow).click();
  await browser.waitUntil(async () => await browser.$(selector).isExisting() && readFileSync(file, 'utf8').includes(addition.trim()), {
    timeout: 30_000, interval: 25, timeoutMsg: selector,
  });
  const seen = Date.now();
  const savedAt = statSync(file).mtimeMs;
  // NTFS хранит доли миллисекунды; Date.now() округлён вниз до целых.
  expect(savedAt).toBeGreaterThanOrEqual(beforeEdit - 1);
  expect(savedAt).toBeLessThan(seen + 1);
  return Math.max(0, seen - savedAt);
}

const QUESTION_TIMEOUT = 180_000;

async function answer(browser: WebdriverIO.Browser, requireProgress: boolean, change: DisplayChange, deadline: number) {
  const timeoutMsg = `Нет доступного вопроса об обновлении ссылок: ${change.from} → ${change.to}`;
  do {
    await browser.waitUntil(() => browser.execute(readyQuestion, change, null), {
      timeout: Math.max(1, deadline - Date.now()), timeoutMsg,
    });
    const elapsed = await browser.execute(readyQuestion, change, requireProgress);
    if (typeof elapsed === 'number') return elapsed;
    // Диалог успел скрыться/смениться между командами драйвера; срок ожидания общий.
  } while (Date.now() < deadline);
  throw new Error(timeoutMsg);
}

async function measureChanges(browser: WebdriverIO.Browser, vault: PerfVault, run: number) {
  const { hub, folder } = vault.fixture;
  const hubRow = `[role="treeitem"][aria-label="${hub}"]`;
  const tagTab = '[role="tab"][aria-label="Теги"]';
  await openFromTree(browser, LONG_TITLE);
  await showView(browser, 'Обратные ссылки');
  record('backlinks', await clickToRows(browser, hubRow, GROUPS, 100));
  const tagsMs = await clickToRows(browser, tagTab, TAG_ROWS, vault.tagKeys.length);
  const keys = await browser.execute((s) => [...document.querySelectorAll<HTMLElement>(s)].map((row) => row.dataset.key).sort(), TAG_ROWS);
  expect(keys).toEqual(vault.tagKeys);
  record('tags', tagsMs);

  const file = path.join(vault.root, `${LONG_TITLE}.md`);
  await openFromTree(browser, LONG_TITLE);
  const original = readFileSync(file);
  record('save.tags', await saved(browser, file, `\n#${TAG}\n`, `[data-key="${TAG}"]`));
  await showView(browser, 'Обратные ссылки');
  const link = `.backlinks button.note[aria-label="Открыть «${LONG_TITLE}»"]`;
  record('save.links', await saved(browser, file, `\nКонтрольная ссылка после сохранения [[${hub}]]\n`, link, hubRow));
  // Убираем добавленную ссылку по окончании замера, чтобы в переименовании
  // по-прежнему участвовали ровно 100 заметок манифеста.
  writeFileSync(file, original);
  await browser.waitUntil(() => browser.execute((s) => document.querySelectorAll(s).length === 100, GROUPS), { timeout: 30_000 });
  await browser.$(hubRow).click();
  await browser.keys('F2');
  const nameField = browser.$('input[aria-label="Новое имя"]');
  const newName = 'Переименованный узел';
  await nameField.waitForDisplayed();
  await browser.keys(['Control', 'a']);
  // WebKitWebDriver склеивает соседние одинаковые клавиши в одном вызове.
  for (const letter of newName) await browser.keys(letter);
  expect(await nameField.getValue()).toBe(newName);
  await browser.keys('Enter');
  const renamed = { from: hub, to: newName };
  if (profileRename) await browser.execute(watchRenameWindow);
  const renameMs = await answer(browser, false, renamed, Date.now() + QUESTION_TIMEOUT);
  expect(existsSync(path.join(vault.root, `${newName}.md`))).toBe(true);
  expect(existsSync(path.join(vault.root, `${hub}.md`))).toBe(false);
  record('rename', renameMs);

  const deadline = Date.now() + QUESTION_TIMEOUT;
  await browser.waitUntil(() => browser.execute(renameShownInTree, renamed), {
    timeout: QUESTION_TIMEOUT, timeoutMsg: `Дерево не завершило переименование ${hub} → ${newName} перед переносом`,
  });
  if (profileRename) {
    const profile = await browser.execute(() => {
      const windowPhases = window.__rzRelinkWindow?.finish();
      const transport = window.__rzRelinkProfile.stop();
      if (!windowPhases || !transport) throw new Error('Нет данных оконного профиля');
      return { windowPhases, transport };
    });
    const { windowPhases, transport } = profile;
    const directory = path.join(RESULTS_DIR, 'perf');
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, `rename-phases-${run}.json`), JSON.stringify({ block, run, canonicalMs: renameMs, ...profile }));
    if (!windowPhases.click || windowPhases.successDom === null || windowPhases.successDom < windowPhases.click ||
        windowPhases.successDom > windowPhases.frame || transport.dropped ||
        !transport.spans.some(([kind, name, , end]) => kind === 'command' && name === 'entry_rename' && end !== null) ||
        !transport.spans.some(([kind, name]) => kind === 'event' && name === 'links:updated') ||
        transport.rust?.length !== 1 || transport.rust[0]?.sample !== (block - 1) * REPEATS + run) {
      throw new Error(`Не все этапы окна и ядра попали в rename-phases-${run}.json (блок ${block})`);
    }
    const delta = (t: number | null) => t === null ? null : Math.round(t - windowPhases.click);
    const key = transport.spans.filter(([, name]) => ['entry_rename', 'links:flush-requested', 'links_flush_done', 'links:updated'].includes(name));
    console.log('[rename-phases]', JSON.stringify({ block, run, elapsed: renameMs, rust: transport.rust[0],
      operations: key.map(([kind, name, start, end]) => [kind, name, delta(start), delta(end)]),
      successDom: delta(windowPhases.successDom), frame: delta(windowPhases.frame) }));
  }
  const gesture = await dragRow(browser, folder, MOVE_TARGET);
  expect(gesture, `Перетаскивание ${folder} → ${MOVE_TARGET}`).toEqual({ started: true, allowed: true, handled: true });
  const sourceDir = path.join(vault.root, folder);
  const movedDir = path.join(vault.root, MOVE_TARGET, folder);
  const moveMs = await answer(browser, true, { from: folder, to: `${MOVE_TARGET}/${folder}` }, deadline).catch(async (cause: unknown) => {
    const visible = await browser.execute(() => ({
      question: document.querySelector('[data-testid="rename-dialog"] h2')?.textContent ?? null,
      from: document.querySelector('[data-testid="rename-dialog"] .from')?.textContent ?? null,
      to: document.querySelector('[data-testid="rename-dialog"] .to')?.textContent ?? null,
      warning: document.querySelector('.notice[data-tone="warning"]')?.textContent ?? null,
    }));
    throw new Error(`После принятого перетаскивания: исходная папка ${existsSync(sourceDir)}, ` +
      `папка назначения ${existsSync(movedDir)}, окно ${JSON.stringify(visible)}; ${String(cause)}`, { cause });
  });
  expect(existsSync(movedDir)).toBe(true);
  expect(existsSync(sourceDir)).toBe(false);
  for (const sample of vault.movedLinks) {
    const text = readFileSync(path.join(vault.root, sample.source), 'utf8');
    expect(text, sample.source).not.toContain(sample.oldLink);
    expect(text.split(sample.newLink).length - 1, sample.source).toBe(sample.expectedCount);
    expect(existsSync(path.join(vault.root, MOVE_TARGET, sample.target))).toBe(true);
  }
  record('move', moveMs);
}

describe(`С2-8.3: окно на ${count} заметок`, () => {
  for (let run = 1; run <= REPEATS; run++) {
    it(`холодное открытие, открытие с индексом, панели и изменения — повтор ${run}`, async () => {
      if (profileRename) console.log('[rename-processes] до холодного окна', run, processCounts());
      const vault = prepareVault(count);
      try {
        const index = path.join(vault.root, '.rhizomind', 'index.json');
        expect(existsSync(index)).toBe(false);
        const cold = await startApp({ pickFolder: vault.root });
        try {
          const tree = await openFromManager(cold.browser, vault);
          coldOpens.push(tree);
          record('tree.cold', tree.total);
          await indexReady(cold.browser);
          await cold.browser.waitUntil(() => existsSync(index), { timeout: 120_000, timeoutMsg: 'не записан index.json' });
        } finally {
          try {
            if (profileRename) console.log('[rename-processes] до закрытия холодного окна', run, processCounts());
          } finally { await cold.stop(); }
        }
        const warm = await startApp({ pickFolder: profileRename ? realpathSync.native(vault.root) : vault.root,
          ...(profileRename ? { relinkSample: (block - 1) * REPEATS + run } : {}),
        });
        try {
          await warm.browser.setTimeout({ script: 150_000 });
          await enterFromManager(warm.browser);
          record('index.warm', await indexReady(warm.browser));
          await measureChanges(warm.browser, vault, run);
        } finally {
          try {
            if (profileRename) console.log('[rename-processes] до закрытия тёплого окна', run, processCounts());
          } finally { await warm.stop(); }
        }
      } finally {
        removeVault(vault);
        if (profileRename) console.log('[rename-processes] после удаления хранилища', run, processCounts());
      }
      completedRuns++;
    });
  }

  afterAll(() => {
    const { complete, progress, summaries, markdown } = windowRun(metrics, REPEATS, completedRuns);
    const directory = path.join(RESULTS_DIR, 'perf');
    const file = path.join(directory, `links-${process.platform}-${count}`);
    mkdirSync(directory, { recursive: true });
    const purpose = enforce ? 'Приёмочные пределы Windows.' : 'Справочное сравнение с пределами С2-8.3.';
    const stages = coldOpens.map((t, i) =>
      `| ${i + 1} | ${ms(t.navigation)} | ${t.domReady === null ? '—' : ms(t.domReady - t.navigation)} | ` +
      `${t.domReady === null ? '—' : ms(t.rendered - t.domReady)} | ${ms(t.total)} |`);
    const breakdown = ['Фазы холодного открытия, мс.', '', '| Повтор | Щелчок → окно | Окно → DOMContentLoaded | DOMContentLoaded → строки | Полное время |',
      '|---|---|---|---|---|', ...stages].join('\n');
    const report = `## Окно С2-8.3, ${process.platform}, ${count} заметок\n\n${purpose}\n\n${markdown}\n\n${breakdown}\n`;
    writeFileSync(`${file}.json`, JSON.stringify({ count, completedRuns, complete, progress, metrics, summaries, coldOpens }, null, 2));
    writeFileSync(`${file}.md`, report);
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    expect(complete, report).toBe(true);
    if (enforce) expect(summaries.filter((s) => s.pass === false).map((s) => s.title), report).toEqual([]);
  });
});
