// Критерий С9.5 (задача 3.2): хранилище из 10 000 заметок — дерево показано
// не позже 3 секунд после открытия; быстрый переход отвечает не дольше 100 мс;
// набор текста в заметке на 5 000 строк без заметных задержек.
//
// Настоящее окно тестовой сборки (`npm run build:e2e`: выпускной профиль
// Cargo, интерфейс встроен в исполняемый файл, плюс порт отладки для
// WebDriver) под tauri-driver, как сценарные тесты tests/e2e.
//
// Что и как меряется (подробно — docs/reviews/2026-11-01-task-3.2-perf.md):
// 1. Дерево: окно «Управление хранилищами» → «Открыть папку как хранилище»
//    (ответ окна выбора папки подставлен) → в новом окне все записи корня в
//    дереве. От щелчка до момента, когда тест увидел дерево (часы теста —
//    оценка сверху: опрос окна добавляет десятки мс). Пять запусков программы.
// 2. Быстрый переход: Ctrl+O → первые пункты списка; затем каждая буква
//    запроса → обновлённый список на экране. Пять запросов (имена настоящих
//    заметок); повтор — худшее нажатие.
// 3. Ввод: открыть «Длинную заметку 5000 строк», печатать в конце, в начале
//    и в середине — по 20 одиночных нажатий (следующее — после кадра с
//    предыдущим, темп ~10–30 символов в секунду, как быстрый набор). Повтор —
//    95-й процентиль задержки «нажатие → кадр» по 60 нажатиям. Предел 100 мс —
//    порог, до которого отклик воспринимается мгновенным (Nielsen, 0,1 с;
//    модель RAIL — ответ на ввод до 100 мс); 50 мс — цель, отмечается в отчёте.
//    Справочно — серия из 30 символов одним вызовом WebDriver: нажатия
//    приходят быстрее, чем человек печатает, и задержка включает очередь.
// Нажатия — временем движка окна (probe.ts), без задержек WebDriver.
// Вывод — по медиане повторов (stats.ts: почему не одна попытка).
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applicationPath, startApp, type Session } from '../e2e/driver.ts';
import { openFromTree, showView } from '../e2e/kt1.ts';
import { saveScreenshot } from '../e2e/screenshot.ts';
import { openFromManager, type TreeOpen } from './open-window.ts';
import { activeBacklink, armProbe, collectProbe, diagnoseBacklink, finishProbe } from './probe.ts';
import { median, ms, nth, renderTable, summarize, type Measured } from './stats.ts';
import { LONG_LINES, LONG_MARKER, LONG_TITLE, NOTES, SEED, prepareVault, removeVault, type PerfVault } from './vault.ts';

const ROOT = path.join(import.meta.dirname, '..', '..');
const REPORT_DIR = path.join(ROOT, 'test-results', 'perf');
const SWITCHER = 'input[role="combobox"][aria-label="Быстрый переход"]';
const OPTION_SELECTED = '[role="option"][aria-selected="true"] .name';

const TREE_REPEATS = 5;
const TYPING_REPEATS = 3;
const SINGLE_KEYS = 20;
/** Серия подряд одним вызовом WebDriver: 29 символов и пробел. */
const BURST = 'fast typing in a long note ok';
const TYPED = 'quick brown fox jumps over ';

const measured: Measured[] = [];
const extra: string[] = [];
let environment: Record<string, string | number> = {};

function log(text: string): void {
  console.log(`[perf] ${text}`);
}

/** Быстрый переход закрыт (остался открытым после сбоя прошлой проверки — Esc). */
async function switcherClosed(browser: WebdriverIO.Browser): Promise<void> {
  if (await browser.$(SWITCHER).isExisting()) await browser.keys('Escape');
  await browser.$(SWITCHER).waitForExist({ reverse: true, timeout: 5_000 });
}

/** Ctrl+O, запрос, Enter на пункте `title`. */
async function openNote(browser: WebdriverIO.Browser, query: string, title: string): Promise<void> {
  await switcherClosed(browser);
  await browser.keys(['Control', 'o']);
  await browser.$(SWITCHER).waitForDisplayed({ timeout: 5_000 });
  await browser.keys(query);
  await browser.waitUntil(
    async () => {
      const name = await browser.execute((sel) => document.querySelector(sel)?.textContent ?? null, OPTION_SELECTED);
      return name === title;
    },
    { timeout: 10_000, timeoutMsg: `быстрый переход: нет пункта ${title}` },
  );
}

/** Каретка: конец, начало или середина длинной заметки (строка без ссылок, в конце строки). */
async function placeCaret(browser: WebdriverIO.Browser, where: 'конец' | 'начало' | 'середина'): Promise<void> {
  // Геометрический центр полотна может оказаться кнопкой встраивания.
  await browser.execute(() => {
    if (document.querySelector('dialog[open], [aria-modal="true"]')) throw new Error('Перед набором открыт диалог');
    document.querySelector<HTMLElement>('.cm-content[contenteditable="true"]')?.focus({ preventScroll: true });
  });
  if (where === 'конец') await browser.keys(['Control', 'End']);
  else if (where === 'начало') await browser.keys(['Control', 'Home']);
  else {
    // Строку в середине выбирает окно, щелчок — по координатам: CodeMirror
    // перерисовывает строки после прокрутки, пометка атрибутом не доживает до щелчка.
    const point = await browser.execute(async () => {
      // Прокручивается ближайший предок текста с прокруткой (не обязательно .cm-scroller).
      let scroller = document.querySelector<HTMLElement>('.cm-content');
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) {
        scroller = scroller.parentElement;
      }
      if (!scroller) throw new Error('нет прокручиваемого предка у текста заметки');
      scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) / 2;
      for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
      const rect = scroller.getBoundingClientRect();
      const box = { top: Math.max(rect.top, 0), bottom: Math.min(rect.bottom, window.innerHeight) };
      const centre = (box.top + box.bottom) / 2;
      const lines = [...document.querySelectorAll<HTMLElement>('.cm-line')]
        .map((line) => ({ rect: line.getBoundingClientRect(), text: line.textContent ?? '', links: line.querySelector('a, button, [class*="link"], [contenteditable="false"]') }))
        .filter(({ rect, text, links }) => rect.top > box.top && rect.bottom < box.bottom && text.length > 10 && !links && !/[[\]()<>`#*_|]|http/.test(text))
        .sort((a, b) => Math.abs(a.rect.top - centre) - Math.abs(b.rect.top - centre));
      const line = lines[0];
      if (!line) throw new Error('нет подходящей строки в середине заметки');
      return { x: Math.round(line.rect.left + 4), y: Math.round(line.rect.top + line.rect.height / 2) };
    });
    await browser.action('pointer').move({ x: point.x, y: point.y, origin: 'viewport' }).down().up().perform();
    await browser.keys('End');
  }
  const editing = await browser.execute(() => document.activeElement?.matches('.cm-content[contenteditable="true"]') === true);
  expect(editing, `Каретка вне редактора: ${where}`).toBe(true);
}

describe(`С9.5: хранилище из ${NOTES} заметок`, () => {
  let vault: PerfVault;
  let session: Session | undefined;

  beforeAll(() => {
    vault = prepareVault();
    log(`хранилище: ${vault.root}; ${NOTES} заметок (зерно ${SEED}), записей в корне ${vault.rootEntries}; генерация ${vault.generateMs} мс`);
    log(`запросы быстрого перехода: ${vault.queries.join(', ')}`);
    environment = {
      'ОС': `${process.platform} ${os.release()}`,
      'Процессор': `${os.cpus()[0]?.model ?? '?'} × ${os.cpus().length}`,
      'Память': `${Math.round(os.totalmem() / 2 ** 30)} ГБ`,
      'Хранилище': `${NOTES} заметок, gen-vault --seed ${SEED} (+ длинная заметка ${LONG_LINES} строк), записей в корне ${vault.rootEntries}`,
      'Генерация хранилища': `${vault.generateMs} мс`,
    };
  });

  afterAll(async () => {
    await session?.stop();
    if (vault) removeVault(vault);
    writeReport();
  });

  /** Сессия в окне хранилища: последняя из замера дерева или новая. */
  async function vaultSession(): Promise<WebdriverIO.Browser> {
    if (!session) {
      session = await startApp({ vault: vault.root });
      await session.browser.$('[role="treeitem"]').waitForDisplayed({ timeout: 60_000 });
    }
    return session.browser;
  }

  it('дерево показано не позже 3 с после открытия хранилища', async () => {
    const runs: TreeOpen[] = [];
    for (let i = 1; i <= TREE_REPEATS; i++) {
      const s = await startApp({ pickFolder: vault.root });
      try {
        const run = await openFromManager(s.browser, vault);
        runs.push(run);
        log(
          `дерево, запуск ${i}: ${ms(run.total)} мс (окно начало загрузку через ${ms(run.navigation)} мс; ` +
            `tree_list ${run.treeList === null ? 'нет данных' : `${ms(run.treeList.start)}–${ms(run.treeList.end)} мс`}; ` +
            `дерево в DOM ${ms(run.rendered)} мс)`,
        );
        if (i === 1) {
          environment['Движок окна'] = await s.browser.execute(() => navigator.userAgent);
          await saveScreenshot(s.browser, 'perf-tree');
        }
      } finally {
        if (i < TREE_REPEATS) await s.stop();
        else session = s;
      }
    }
    // Критерий плана — на Windows (задача 3.2: «в CI на Windows»). На Linux
    // замер справочный: в CI (Xvfb без сеанса D-Bus) новое окно появляется
    // через ~6 с после щелчка, локально — через ~1 с (разбор — находка Н1 в
    // docs/reviews/2026-11-01-task-3.2-perf.md), а Linux в 0.1 — не целевая платформа.
    const linux = process.platform === 'linux';
    measured.push({
      id: 'tree',
      title: linux ? 'Дерево показано после открытия хранилища (Linux — справочно)' : 'Дерево показано после открытия хранилища',
      limitMs: linux ? null : 3000,
      repeatStat: 'max',
      repeats: runs.map((r) => [r.total]),
    });
    const phase = (id: string, title: string, values: (number | null)[]) => {
      const known = values.filter((v): v is number => v !== null);
      if (known.length > 0) measured.push({ id, title, limitMs: null, repeatStat: 'max', repeats: known.map((v) => [v]) });
    };
    phase('tree.core', 'Дерево: щелчок → окно начало загрузку (ядро: обход папки, индекс; создание окна)', runs.map((r) => r.navigation));
    phase('tree.dom', 'Дерево: начало загрузки окна → DOMContentLoaded (скрипт интерфейса)', runs.map((r) => (r.domReady === null ? null : r.domReady - r.navigation)));
    phase('tree.ui', 'Дерево: DOMContentLoaded → строки в DOM (запуск интерфейса, tree_list, отрисовка)', runs.map((r) => (r.domReady === null ? null : r.rendered - r.domReady)));
    phase('tree.boot', 'Дерево: загрузка окна → запрос tree_list', runs.map((r) => (r.treeList ? r.treeList.start - r.navigation : null)));
    phase('tree.list', 'Дерево: запрос tree_list (ядро + IPC)', runs.map((r) => (r.treeList ? r.treeList.end - r.treeList.start : null)));
    phase('tree.render', 'Дерево: ответ tree_list → строки в DOM', runs.map((r) => (r.treeList ? r.rendered - r.treeList.end : null)));
  });

  it('быстрый переход отвечает не дольше 100 мс', async () => {
    const browser = await vaultSession();
    const repeats: number[][] = [];
    const opens: number[] = [];
    const ipc: number[] = [];
    for (const query of vault.queries) {
      await switcherClosed(browser);
      await armProbe(browser, 'options');
      await browser.keys(['Control', 'o']);
      const open = nth(await collectProbe(browser, 1), 0);
      await finishProbe(browser);
      await armProbe(browser, 'listbox');
      let keys: number[] = [];
      try {
        for (const letter of query) {
          await browser.keys(letter);
          keys = await collectProbe(browser, keys.length + 1);
        }
      } finally {
        await saveScreenshot(browser, 'perf-switcher');
      }
      const extras = await finishProbe(browser);
      ipc.push(...extras.ipc.filter((e) => e.command.startsWith('switcher_search')).map((e) => e.ms));
      expect(await browser.$(SWITCHER).getValue()).toBe(query);
      opens.push(open);
      repeats.push([open, ...keys]);
      log(`быстрый переход «${query}»: открытие ${ms(open)} мс, буквы ${keys.map(ms).join(' / ')} мс`);
      await browser.keys('Escape');
    }
    measured.push({ id: 'switcher', title: 'Быстрый переход: отклик (открытие и каждая буква)', limitMs: 100, repeatStat: 'max', repeats });
    measured.push({ id: 'switcher.open', title: 'Быстрый переход: Ctrl+O → список', limitMs: null, repeatStat: 'max', repeats: opens.map((v) => [v]) });
    if (ipc.length > 0) {
      measured.push({ id: 'switcher.ipc', title: 'Быстрый переход: запрос switcher_search (ядро + IPC)', limitMs: null, repeatStat: 'max', repeats: [ipc] });
    }
  });

  it(`набор текста в заметке на ${LONG_LINES} строк без заметных задержек`, async () => {
    const browser = await vaultSession();
    const repeats: number[][] = [];
    const bursts: number[][] = [];
    const opens: number[] = [];
    let longTasks: number[] = [];
    let eventMax = 0;
    for (let r = 0; r < TYPING_REPEATS; r++) {
      await openNote(browser, 'длинная зам', LONG_TITLE);
      await armProbe(browser, 'editor-text', LONG_MARKER);
      await browser.keys('Enter');
      const open = nth(await collectProbe(browser, 1, 30_000), 0);
      await finishProbe(browser);
      opens.push(open);
      await browser.$('.cm-content').waitForDisplayed({ timeout: 10_000 });

      const latencies: number[] = [];
      const burstLatencies: number[] = [];
      for (const where of ['конец', 'начало', 'середина'] as const) {
        await placeCaret(browser, where);
        await armProbe(browser, 'editor');
        for (let i = 0; i < SINGLE_KEYS; i++) {
          await browser.keys(TYPED.charAt(i % TYPED.length));
          await collectProbe(browser, i + 1);
        }
        await browser.keys(`${BURST} `);
        const all = await collectProbe(browser, SINGLE_KEYS + BURST.length + 1, 20_000);
        const extras = await finishProbe(browser);
        longTasks = longTasks.concat(extras.longTasks);
        eventMax = Math.max(eventMax, extras.eventMax);
        const single = all.slice(0, SINGLE_KEYS);
        const burst = all.slice(SINGLE_KEYS);
        latencies.push(...single);
        burstLatencies.push(...burst);
        log(
          `ввод, повтор ${r + 1}, ${where}: одиночные — медиана ${ms(median(single))}, ` +
            `худшее ${ms(Math.max(...single))} мс; серия — худшее ${ms(Math.max(...burst))} мс`,
        );
      }
      repeats.push(latencies);
      bursts.push(burstLatencies);
      if (r === 0) await saveScreenshot(browser, 'perf-typing');
      // Заголовок подтверждает завершённый переход. Маркер первой строки
      // исчезает из DOM уже при прокрутке виртуализированного редактора.
      await openFromTree(browser, vault.fixture.hub);
    }
    const typing: Measured = {
      id: 'typing',
      title: `Ввод в заметке на ${LONG_LINES} строк: нажатие → кадр (95-й процентиль)`,
      limitMs: 100,
      repeatStat: 'p95',
      repeats,
    };
    measured.push(typing);
    measured.push({ id: 'typing.max', title: 'Ввод: худшее одиночное нажатие в повторе', limitMs: null, repeatStat: 'max', repeats });
    measured.push({ id: 'typing.burst', title: `Ввод: серия ${BURST.length + 1} символов без пауз (95-й процентиль, с очередью)`, limitMs: null, repeatStat: 'p95', repeats: bursts });
    measured.push({ id: 'note.open', title: `Открытие заметки на ${LONG_LINES} строк (Enter → текст на экране)`, limitMs: null, repeatStat: 'max', repeats: opens.map((v) => [v]) });
    const p95 = summarize(typing).median;
    extra.push(
      `Ввод: цель 50 мс по 95-му процентилю ${p95 <= 50 ? 'достигнута' : 'НЕ достигнута'} (${ms(p95)} мс).`,
      longTasks.length > 0
        ? `Длинные задачи (> 50 мс) за время ввода: ${longTasks.length}, самая долгая ${ms(Math.max(...longTasks))} мс.`
        : 'Длинных задач (> 50 мс) за время ввода нет или движок не даёт Long Tasks API.',
      eventMax > 0 ? `Event Timing: самое долгое событие ввода ${ms(eventMax)} мс.` : 'Event Timing: событий дольше 16 мс нет или движок не даёт API.',
    );
  });

  it('набор в тех же 5000 строк при работе индексатора', async () => {
    const b = await vaultSession();
    const file = path.join(vault.root, `${vault.fixture.hub}.md`);
    const original = readFileSync(file);
    const addedLink = `\n[[${LONG_TITLE}]]\n`;
    const withLink = Buffer.concat([original, Buffer.from(addedLink)]);
    const source = vault.fixture.hub;
    const state = () => b.execute(activeBacklink, LONG_TITLE, source);
    await openFromTree(b, LONG_TITLE);
    await showView(b, 'Обратные ссылки');
    await b.waitUntil(async () => await state() === 'absent', {
      timeout: 30_000, timeoutMsg: 'Панель открытой длинной заметки не показала «Нет обратных ссылок» до начала набора',
    });
    const repeats: number[][] = [];
    let linked = false;
    try {
      for (let r = 0; r < TYPING_REPEATS; r++) {
        const latencies: number[] = [];
        for (const where of ['конец', 'начало', 'середина'] as const) {
          await placeCaret(b, where);
          expect(await state()).toBe(linked ? 'present' : 'absent');
          await armProbe(b, 'editor');
          linked = !linked;
          const expected = linked ? 'present' : 'absent';
          let observed = false;
          let minimumKeys = SINGLE_KEYS;
          let samples: number[] = [];
          const started = performance.now();
          for (let i = 0; i < minimumKeys || !observed; i++) {
            if (performance.now() - started > 30_000) {
              const disk = readFileSync(file);
              const onDisk = disk.equals(original) ? 'исходный' : disk.equals(withLink) ? 'с добавленной ссылкой' : 'другие байты';
              const detail = await b.execute(diagnoseBacklink, LONG_TITLE, source);
              throw new Error(`Индекс не обновил обратные ссылки во время набора: повтор ${r + 1}, ${where}, ` +
                `источник «${source}», ожидалось ${expected}, файл ${onDisk}, нажатий ${i}; ${detail}`);
            }
            await b.keys(TYPED.charAt(i % TYPED.length));
            samples = await collectProbe(b, i + 1);
            if (i === 0) {
              if (linked) appendFileSync(file, addedLink);
              else writeFileSync(file, original);
            }
            if (!observed && await state() === expected) {
              observed = true;
              minimumKeys = Math.max(minimumKeys, i + 2);
            }
          }
          await finishProbe(b);
          expect(await state()).toBe(expected);
          expect(readFileSync(file).equals(linked ? withLink : original)).toBe(true);
          // Та же длина серии, что в С9.5. Обновление панели произошло в ходе
          // измеряемой серии, в том числе если наблюдателю понадобилось >20 клавиш.
          latencies.push(...samples.slice(-SINGLE_KEYS));
        }
        repeats.push(latencies);
      }
    } finally {
      writeFileSync(file, original);
    }
    measured.push({ id: 'typing.active', title: 'Ввод в 5000 строк при обновлении индекса (95-й процентиль)',
      limitMs: process.platform === 'win32' ? 100 : null, repeatStat: 'p95', repeats });
  });

  // Справочно, для профиля (находка Н1): на Linux CI окно хранилища под
  // WebDriver появляется через ~6 с после щелчка, локально — через ~1 с. Здесь —
  // то же открытие (хранилище при запуске, RHIZOMIND_E2E_VAULT) без tauri-driver
  // и WebKitWebDriver: от запуска процесса до окна с именем хранилища в X11
  // (tests/e2e/x11-titles.py). Локально 0,8–1,5 с, в CI 24–31 с: секунды
  // добавляет окружение CI, а не WebDriver.
  it.runIf(process.platform === 'linux')('справочно: окно хранилища без WebDriver (Linux, X11)', async () => {
    const titles = path.join(ROOT, 'tests', 'e2e', 'x11-titles.py');
    const runs: number[] = [];
    for (let i = 0; i < 3; i++) {
      const profile = mkdtempSync(path.join(os.tmpdir(), 'rhizomind-perf-profile-'));
      const started = Date.now();
      const app = spawn(applicationPath('webdriver'), [], {
        stdio: 'ignore',
        env: { ...process.env, RHIZOMIND_E2E_PROFILE_DIR: profile, RHIZOMIND_E2E_VAULT: vault.root },
      });
      try {
        for (;;) {
          if (Date.now() - started > 60_000) throw new Error('окно хранилища не показано за 60 с');
          if (app.exitCode !== null) throw new Error(`программа вышла с кодом ${app.exitCode}`);
          const shown = execFileSync('python3', ['-I', titles, String(app.pid)], { encoding: 'utf8' });
          if (shown.includes(vault.root.split(path.sep).at(-1) ?? '')) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        runs.push(Date.now() - started);
        log(`без WebDriver, запуск ${i + 1}: окно хранилища через ${runs.at(-1)} мс после запуска процесса`);
      } finally {
        const exited = new Promise((resolve) => app.once('exit', resolve));
        app.kill('SIGKILL');
        await exited;
        rmSync(profile, { recursive: true, force: true });
      }
    }
    measured.push({
      id: 'linux.nodriver',
      title: 'Linux без WebDriver: запуск процесса → окно хранилища в X11 (ядро: обход, индекс; окно)',
      limitMs: null,
      repeatStat: 'max',
      repeats: runs.map((v) => [v]),
    });
  });

  it('сводка: критерии С9.5 укладываются в пределы', () => {
    const summaries = measured.map(summarize);
    const failed = summaries.filter((s) => s.pass === false);
    expect(
      failed.map((s) => s.title),
      `критерий С9.5 не выполнен:\n${renderTable(summaries)}`,
    ).toEqual([]);
    const verdicts = ['switcher', 'typing'];
    if (process.platform !== 'linux') verdicts.unshift('tree');
    if (process.platform === 'win32') verdicts.push('typing.active');
    expect(summaries.filter((s) => s.pass !== null).map((s) => s.id)).toEqual(verdicts);
  });
});

function writeReport(): void {
  mkdirSync(REPORT_DIR, { recursive: true });
  const summaries = measured.map(summarize);
  const baseline = summaries.find((s) => s.id === 'typing');
  const active = summaries.find((s) => s.id === 'typing.active');
  // Окончательная методика решения 103, отчёт 3.2 от 01.11.2026.
  const historical = process.platform === 'win32' ? 5.2 : process.platform === 'linux' ? 11 : null;
  const typingComparison = baseline && active ? {
    historicalRun: '41309090609', historicalP95Ms: historical,
    currentBaselineP95Ms: baseline.median, activeIndexP95Ms: active.median,
    deltaFromCurrentBaselineMs: active.median - baseline.median,
    deltaFromHistoricalMs: historical === null ? null : active.median - historical,
  } : null;
  if (typingComparison) {
    const c = typingComparison;
    extra.push(
      `Ввод, медиана p95 (три повтора, по 20 нажатий в конце, начале и середине): штатный замер С9.5 ${ms(c.currentBaselineP95Ms)} мс, ` +
      `при действительном обновлении индекса ${ms(c.activeIndexP95Ms)} мс. Разница ${ms(c.deltaFromCurrentBaselineMs)} мс.`,
    );
    if (c.historicalP95Ms !== null && c.deltaFromHistoricalMs !== null) extra.push(
      `В выпуске 0.1 на ${process.platform} было ${ms(c.historicalP95Ms)} мс (CI ${c.historicalRun}). ` +
      `Разница при обновлении индекса ${ms(c.deltaFromHistoricalMs)} мс. Порог отклика С9.5 — 100 мс.`,
    );
  }
  const name = `perf-${process.platform}`;
  writeFileSync(
    path.join(REPORT_DIR, `${name}.json`),
    `${JSON.stringify({ environment, summaries, measured, notes: extra, typingComparison }, null, 2)}\n`,
  );
  const markdown = [
    `## Производительность (С9.5), ${process.platform}`,
    '',
    ...Object.entries(environment).map(([key, value]) => `- ${key}: ${value}`),
    '',
    renderTable(summaries),
    '',
    ...extra.map((line) => `- ${line}`),
    '',
  ].join('\n');
  writeFileSync(path.join(REPORT_DIR, `${name}.md`), markdown);
  console.log(`\n${markdown}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}
