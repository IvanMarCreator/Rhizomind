// Автономный архив. Не запускает драйвер и не подготавливает список хранилищ.
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, watch, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { getSystemErrorMap } from 'node:util';
import { expect, test } from 'vitest';
import { WEBDRIVER_BUILD_MARKER } from '../../tools/package-portable/build-kind.ts';
import { assertGraphBinary, assertResources, resources, unpackCheckedGraph } from '../../tools/graph-benchmark/package.ts';
import { descendants, processes as listProcesses, sameInstance, type ProcessInfo, type RunCommand } from '../../tools/traces/processes.ts';
import { checkRegistryChanges, diffRegistry, parseRegExport, type RegExport } from '../../tools/traces/registry.ts';

const workDir = path.resolve(import.meta.dirname, '../../scratchpad/graph04-tools');

function graphDiagnostics(execute: RunCommand = execFileSync, env = process.env) {
  // На Windows запуск консоли PowerShell менял Recent во время проверки.
  // Окно самого стенда запускается отдельно через spawn.
  const run: RunCommand = (file, args, options) => execute(file, args, { ...options, windowsHide: true });
  return {
    processes: () => listProcesses(run),
    exportRegistry: (file: string) => run('reg.exe', ['export', 'HKCU', file, '/y'], { stdio: 'ignore' }),
    // Не закрывать чужое окно при повторном использовании PID.
    requestClose: (pid: number, exe: string) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$p = Get-Process -Id ' + pid + ' -ErrorAction Stop; ' +
      'if ($p.Path -ne $env:RHIZOMIND_TRACE_EXE -or -not $p.CloseMainWindow()) { exit 1 }'],
    { env: { ...env, RHIZOMIND_TRACE_EXE: exe }, stdio: 'ignore', timeout: 10_000 }),
  };
}

const { processes, exportRegistry, requestClose } = graphDiagnostics();

test('graphTrace скрывает консоли только диагностических команд графа', () => {
  const calls: [string, boolean | undefined][] = [];
  const run: RunCommand = (command, _args, options) => {
    calls.push([command, options.windowsHide]);
    return '[]';
  };
  const tools = graphDiagnostics(run, {});
  expect(tools.processes()).toEqual([]);
  tools.exportRegistry('synthetic.reg');
  tools.requestClose(42, 'synthetic.exe');
  listProcesses(run);
  expect(calls).toEqual([
    ['powershell', true], ['reg.exe', true], ['powershell.exe', true], ['powershell', undefined],
  ]);
});

test('graphTrace не разрешает запись списка хранилищ, профиля и посторонних файлов кэша', () => {
  const known = (name: string, removed = false) => accounted(workDir, path.join(workDir, name), !removed, removed);
  expect(known('Rhizomind/vaults.json')).toBe(false);
  expect(known('Rhizomind/vaults.json', true)).toBe(false);
  expect(known('Rhizomind/backup.json')).toBe(false);
  expect(known('D3DSCache/1234567890abcdef/shader.bin')).toBe(true);
  expect(known('D3DSCache/other/shader.bin')).toBe(false);
  expect(known('D3DSCache/1234567890abcdef/a/b')).toBe(false);
  expect(known('Microsoft/OneAuth/accounts/abcd')).toBe(true);
  expect(known('Microsoft/OneAuth/accounts/abcd', true)).toBe(false);
});

test('graphTrace сообщает только фиксированные категории и числа неучтённых изменений', () => {
  const local = path.resolve('private-user', 'local');
  const temp = path.join(local, 'temp');
  const current = path.join(temp, 'rhizomind-webview-17-0123456789abcdef');
  const secret = path.join(local, 'Rhizomind', 'private-name.secret');
  const recent = path.resolve('private-user', 'roaming', 'Microsoft', 'Windows', 'Recent', 'private-link');
  const before: Snapshot = new Map([[secret, 'old-stamp'], [recent, 'private-stamp']]);
  const during: Snapshot = new Map([
    [secret, 'new-stamp'], [path.join(current, 'private-cache'), 'private-stamp'],
    [path.join(temp, 'private-A.secret'), 'private-stamp'], [path.join(temp, 'private-B.data'), 'private-stamp'],
    [path.join(temp, 'private-dir') + path.sep, 'dir'],
    [path.join(local, 'D3DSCache/1234567890abcdef/shader.bin'), 'accounted'],
  ]);
  expect(() => checkFiles(before, during, local, temp, new Set(), current)).toThrow(new Error(
    'Неучтённые изменения при работе (5) — Recent, файл, удаление = 1 | TEMP, каталог, создание = 1' +
    ' | TEMP, файл, создание = 2 | профиль редактора, файл, изменение = 1',
  ));
  expect(() => checkFiles(new Map(), new Map([[path.join(current, 'private-cache'), 'stamp']]),
    local, temp, new Set())).toThrow(new Error(
    'Неучтённые изменения после выхода (1) — профиль WebView2, файл, создание = 1',
  ));
});

test('graphTrace различает точные пути Recent и отклоняет даже краткое совпадение с контролем', () => {
  const local = path.resolve('private-user', 'local');
  const recent = path.resolve('private-user', 'roaming', 'Microsoft', 'Windows', 'Recent');
  const custom = path.join(recent, 'CustomDestinations', 'private.secret');
  const auto = path.join(recent, 'AutomaticDestinations', 'private.secret');
  const other = path.join(recent, 'CustomDestinationsExtra', 'private.secret');
  const start: Snapshot = new Map([[custom, 'before'], [auto, 'before'], [other, 'before']]);
  const control = new Map(start).set(custom, 'control');
  const launch = new Map(control).set(other, 'noise');
  const during = new Map(launch).set(custom, 'live');
  const after = new Map(launch).set(auto, 'exit');
  expect(recentSummary(recent, start, control, launch, during, after)).toBe(
    'контроль, CustomDestinations = 1 | до запуска, Recent прочее = 1 | ' +
    'при работе, CustomDestinations = 1, совпало с контролем = 1 | после выхода, AutomaticDestinations = 1, совпало с контролем = 0',
  );
  const check = (sample: Snapshot, current?: string) =>
    () => checkFiles(launch, sample, local, path.join(local, 'temp'), new Set(), current);
  expect(check(during, path.join(local, 'temp', 'profile'))).toThrow(new Error(
    'Неучтённые изменения при работе (1) — CustomDestinations, файл, изменение = 1',
  ));
  expect(check(during)).toThrow(new Error('Неучтённые изменения после выхода (1) — CustomDestinations, файл, изменение = 1'));
  expect(() => checkFiles(launch, during, local, path.join(local, 'temp'), new Set(), 'current', after)).toThrow(new Error(
    'Неучтённые изменения при работе (1) — CustomDestinations, файл, изменение = 1 | ' +
    'Неучтённые изменения после выхода (1) — AutomaticDestinations, файл, изменение = 1',
  ));
  expect(recentSummary(recent, start, start, start, start, start)).toBe(
    'контроль = 0 | до запуска = 0 | при работе = 0 | после выхода = 0',
  );
});

test('graphTrace замечает возврат Recent к старому снимку после запуска', () => {
  const local = path.resolve('private-user', 'local');
  const file = path.resolve('private-user', 'roaming', 'Microsoft', 'Windows', 'Recent', 'private.secret');
  const empty: Snapshot = new Map();
  const present: Snapshot = new Map([[file, 'stamp']]);
  const verify = (before: Snapshot, launch: Snapshot, sample: Snapshot) =>
    () => checkFiles(before, sample, local, path.join(local, 'temp'), new Set(), 'current', sample,
      { launch, during: sample, after: sample });
  expect(verify(empty, present, empty)).toThrow(/при работе.*Recent, файл, удаление.*после выхода.*Recent, файл, удаление/);
  expect(verify(present, empty, present)).toThrow(/при работе.*Recent, файл, создание.*после выхода.*Recent, файл, создание/);
  expect(verify(empty, present, present)).toThrow(/при работе.*Recent, файл, создание/);
});

test('graphTrace не обходит ссылки в пути Recent и не раскрывает путь при отказе доступа', () => {
  const roaming = path.resolve('private-user', 'roaming');
  const message = new Error('Недоступны метаданные Recent');
  const visited: string[] = [];
  expect(() => recentSnapshot(roaming, (dir) => {
    visited.push(dir);
    return false;
  })).toThrow(message);
  expect(visited).toEqual([path.join(roaming, 'Microsoft')]);
  expect(() => recentSnapshot(roaming, () => { throw new Error(roaming); })).toThrow(message);
  for (const code of ['EPERM', 'ENOENT']) {
    expect(() => recentSnapshot(roaming, () => { throw Object.assign(new Error(roaming), { code }); }))
      .toThrow(new Error('Недоступны метаданные Recent (' + code + ')'));
  }
});

test('graphTrace разрешает лишь полную уборку прежней папки завершённого процесса', () => {
  const temp = path.join(workDir, 'temp');
  const old = path.join(temp, 'rhizomind-webview-17-0123456789abcdef');
  const dir = old + path.sep;
  const files: Snapshot = new Map([[dir, 'dir'], [path.join(old, 'cache'), 'file']]);
  const removed = (before: Snapshot, after: Snapshot = new Map(), live: number[] = []) =>
    () => checkFiles(before, after, workDir, temp, new Set(live));
  expect(removed(files)).not.toThrow();
  expect.soft(removed(new Map([[old, 'file']]))).toThrow(/Неучтённые/);
  expect.soft(removed(new Map([[dir.replace('-17-', '-4294967296-'), 'dir']]))).toThrow(/Неучтённые/);
  expect.soft(removed(files, new Map([[dir, 'dir']]))).toThrow(/Неучтённые/);
  expect.soft(removed(files, new Map(), [17])).toThrow(/Неучтённые/);
});

test('graphTrace видит исчезновение метки в HKCU и не принимает пустую выгрузку', () => {
  const clean = parseRegExport('[HKEY_CURRENT_USER\\Software]\r\n');
  const marked = parseRegExport('[HKEY_CURRENT_USER\\Software\\Sample]\r\n"key"="Rhizomind"');
  const changed = parseRegExport('[HKEY_CURRENT_USER\\Software\\Sample]\r\n"key"="other"');
  expect(() => checkRegistry(clean, changed, 'synthetic')).not.toThrow();
  expect(() => checkRegistry(clean, marked, 'synthetic')).toThrow(/HKCU/);
  expect.soft(() => checkRegistry(marked, changed, 'synthetic')).toThrow(/HKCU/);
  expect.soft(() => checkRegistry(marked, clean, 'synthetic')).toThrow(/HKCU/);
  expect.soft(() => checkRegistry(parseRegExport(''), clean, 'synthetic')).toThrow(/HKCU/);
  expect.soft(() => checkRegistry(clean, parseRegExport(''), 'synthetic')).toThrow(/HKCU/);
});

test('graphTrace отслеживает поздних потомков по дереву и папке, исключает повторное использование PID', () => {
  const data = 'C:\\Synthetic Profile\\EBWebView';
  const proc = (id: number, parent: number, created: string, folder?: string): ProcessInfo => ({
    Name: 'msedgewebview2.exe', ProcessId: id, ParentProcessId: parent, Created: created,
    CommandLine: folder ? '--user-data-dir="' + folder + '" --type=renderer' : '',
  });
  const early = proc(20, 10, '100', data);
  const late = proc(30, 20, '101');
  const orphan = proc(40, 99, '102', data);
  const reused = proc(20, 99, '105', data + '-other');
  expect.soft(survivors([early], [late], data)).toEqual([late]);
  expect.soft(survivors([early], [orphan], data)).toEqual([orphan]);
  expect.soft(survivors([early], [reused, late], data)).toEqual([late]);
  expect(survivors([early], [reused, proc(30, 20, '106')], data)).toEqual([]);
  expect(survivors([early], [proc(30, 20, '99')], data)).toEqual([]);
  const debug = { ...orphan, CommandLine: orphan.CommandLine + ' --remote-debugging-pipe' };
  expect(() => remember([early], survivors([early], [debug], data))).toThrow(/отладк/);
});

test('graphTrace ждёт процесс отрисовки и не принимает подмену корневого процесса', () => {
  const known: ProcessInfo[] = [];
  const main = { Name: 'graph.exe', ProcessId: 10, ParentProcessId: 1, Created: '10', CommandLine: '' };
  const browser = { ...main, Name: 'msedgewebview2.exe', ProcessId: 20, ParentProcessId: 10, Created: '11' };
  const renderer = { ...browser, ProcessId: 30, ParentProcessId: 20, Created: '12', CommandLine: '--type=renderer' };
  expect.soft(browserFor(10, known, [main, browser])).toBeUndefined();
  expect(browserFor(10, known, [main, browser, renderer])).toBe(browser);
  const other = { ...browser, ProcessId: 19 };
  expect(browserFor(10, known, [main, other, browser, renderer])).toBe(browser);
  expect(browserFor(10, known, [main, browser, { ...renderer, ParentProcessId: 10 }])).toBeUndefined();
  expect.soft(() => browserFor(10, known, [{ ...main, Created: '13' }])).toThrow(/процесс/);
});

test('graphArchive отбрасывает подмену, переименование и добавление ресурсов', () => {
  mkdirSync(workDir, { recursive: true });
  const dir = mkdtempSync(path.join(workDir, 'manifest-'));
  try {
    const isolation = path.join(dir, 'isolation');
    const ui = path.join(dir, 'ui');
    const js = path.join(ui, 'assets', 'bundle.js');
    mkdirSync(path.dirname(js), { recursive: true });
    mkdirSync(isolation);
    writeFileSync(path.join(isolation, 'index.html'), 'frame');
    writeFileSync(path.join(isolation, 'index.js'), 'filter');
    writeFileSync(path.join(ui, 'index.html'), 'app');
    writeFileSync(js, 'original');
    const checked = resources(ui, isolation);
    assertResources(checked, ui, isolation);
    writeFileSync(js, 'modified');
    expect(() => assertResources(checked, ui, isolation)).toThrow(/ресурс/);
    writeFileSync(js, 'original');
    renameSync(js, js + '.renamed');
    expect(() => assertResources(checked, ui, isolation)).toThrow(/ресурс/);
    renameSync(js + '.renamed', js);
    writeFileSync(path.join(isolation, 'extra.js'), 'changed');
    expect(() => assertResources(checked, ui, isolation)).toThrow(/ресурс/);
    expect(() => resources(ui, isolation)).toThrow(/ресурс/);
    rmSync(path.join(isolation, 'extra.js'));
    writeFileSync(path.join(isolation, 'filter.test.ts'), 'test scenario');
    expect(() => resources(ui, isolation)).toThrow(/ресурс/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('graphArchive отклоняет редактор и сборку с WebDriver', () => {
  const graph = Buffer.from('RHIZOMIND_GRAPH_BENCHMARK');
  const webdriver = Buffer.concat([graph, Buffer.from(WEBDRIVER_BUILD_MARKER)]);
  assertGraphBinary(graph, false);
  assertGraphBinary(webdriver, true);
  expect(() => assertGraphBinary(Buffer.from('editor'), false)).toThrow();
  expect(() => assertGraphBinary(webdriver, false)).toThrow();
  expect(() => assertGraphBinary(graph, true)).toThrow();
  expect(() => assertGraphBinary(Buffer.concat([graph, Buffer.from('/filter.test.ts')]), false)).toThrow(/тест/);
});

type Snapshot = Map<string, string>;
type RecentSamples = { launch: Snapshot; during: Snapshot; after: Snapshot };

function metadataError(scope: string, error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const known = [...getSystemErrorMap().values()].some(([name]) => name === code);
  return new Error('Недоступны метаданные ' + scope + (known ? ' (' + code + ')' : ''));
}

// Только метаданные. Содержимое пользовательских файлов, включая vaults.json,
// не открываем. Ссылки и точки соединения не обходим.
function snapshot(roots: string[], recentOnly = false): Snapshot {
  const files: Snapshot = new Map();
  function walk(dir: string) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // Системные папки без прав чтения и исчезнувшие временные каталоги.
      if (!recentOnly && !roots.includes(dir) && ['EPERM', 'EACCES', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
      throw error;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        files.set(file + path.sep, 'dir');
        walk(file);
      } else {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat) files.set(file, [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/'));
      }
    }
  }
  try {
    for (const root of roots) walk(root);
  } catch (error) {
    throw metadataError(recentOnly ? 'Recent' : 'профиля', error);
  }
  return files;
}

function recentSnapshot(roaming: string, directory = (dir: string) => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
  let dir = roaming;
  try {
    for (const name of ['Microsoft', 'Windows', 'Recent']) {
      dir = path.join(dir, name);
      const valid = directory(dir); // lstat не переходит по ссылкам и junction.
      if (valid === undefined) return new Map<string, string>();
      if (!valid) throw new Error();
    }
  } catch (error) {
    throw metadataError('Recent', error);
  }
  return snapshot([dir], true);
}

function recentArea(file: string) {
  const tail = /[\\/]Microsoft[\\/]Windows[\\/]Recent[\\/](.*)$/i.exec(file)?.[1];
  if (tail === undefined) return 'Roaming';
  if (/^CustomDestinations[\\/]/i.test(tail)) return 'CustomDestinations';
  if (/^AutomaticDestinations[\\/]/i.test(tail)) return 'AutomaticDestinations';
  return /[\\/]/.test(tail) ? 'Recent прочее' : 'Recent';
}

function recentPart(root: string, sample: Snapshot) {
  const files: Snapshot = new Map();
  const prefix = root + path.sep;
  for (const [file, stamp] of sample) {
    if (file !== prefix && file.startsWith(prefix)) files.set(file, stamp);
  }
  return files;
}

// Совпадение полного пути с контролем не устанавливает причину и никогда не разрешает запись.
function recentSummary(root: string, start: Snapshot, control: Snapshot, launch: Snapshot, during: Snapshot, after: Snapshot) {
  const touched = new Set<string>();
  const lines: string[] = [];
  const prefix = root + path.sep;
  function compare(phase: string, from: Snapshot, to: Snapshot, matches = false) {
    const totals = new Map<string, { count: number; matches: number }>();
    function record(file: string) {
      if (!file.startsWith(prefix) || file.endsWith(path.sep)) return;
      const area = recentArea(file);
      const row = totals.get(area) ?? { count: 0, matches: 0 };
      row.count++;
      if (phase === 'контроль') touched.add(file);
      else if (touched.has(file)) row.matches++;
      totals.set(area, row);
    }
    for (const [file, stamp] of from) if (to.get(file) !== stamp) record(file);
    for (const file of to.keys()) if (file.startsWith(prefix) && !from.has(file)) record(file);
    if (!totals.size) lines.push(phase + ' = 0');
    for (const [area, row] of totals) {
      lines.push(phase + ', ' + area + ' = ' + row.count +
        (matches ? ', совпало с контролем = ' + row.matches : ''));
    }
  }
  compare('контроль', start, control);
  compare('до запуска', control, launch);
  compare('при работе', launch, during, true);
  compare('после выхода', launch, after, true);
  return lines.join(' | ');
}

// Те же точные границы, что в tests/e2e/traces.test.ts и SECURITY.md,
// но без исключения для Rhizomind/vaults.json или его копий.
function accounted(local: string, file: string, added: boolean, removed: boolean) {
  const p = path.relative(local, file).split(path.sep).join('/');
  const dir = file.endsWith(path.sep);
  if (/^D3DSCache\/[a-f0-9]{16}\/[^/]+$/i.test(p) && !dir) return true;
  if (removed) return false;
  if (/^D3DSCache(?:\/[a-f0-9]{16})?$/i.test(p) && dir) return true;
  if (/^Microsoft\/OneAuth(?:\/accounts)?$/i.test(p) && dir) return true;
  if (/^Microsoft\/OneAuth\/accounts\/[a-f0-9]+$/i.test(p) && !dir) return true;
  if (p === 'Microsoft/Credentials/DFBE70A7E5CC19A398EBF1B96859CE5D') return added && !dir;
  if (p === 'Microsoft/TokenBroker/Cache/01c5cb21ab1d4fd56e65159d6c36cd5db1f647e1.tbres') return !dir;
  // Известный фон Windows, выгрузка куста HKCU и PowerShell самого теста.
  return /^Microsoft\/(?:Windows\/)?PowerShell\//i.test(p)
    || /^Microsoft\/CLR_v4\.0\/UsageLogs\/powershell[^/]*\.log$/i.test(p)
    || /^Microsoft\/Windows\/(?:WebCache\/|UsrClass\.dat[^/]*$)/i.test(p);
}

// Тот же формат и границы u32, что у webview_traces::owner_pid.
function profileOwner(name: string) {
  const match = /^rhizomind-webview-(\d{1,10})-[a-f0-9]{16}$/.exec(name);
  if (match && Number(match[1]) <= 0xffff_ffff) return Number(match[1]);
}

// Только фиксированные названия для журнала CI. Эти категории не влияют на допуск.
function changeArea(file: string, local: string, temp: string) {
  if (file.startsWith(workDir + path.sep)) return 'папка теста';
  if (file.startsWith(temp + path.sep)) {
    const parts = path.relative(temp, file).split(path.sep);
    if (profileOwner(parts[0] ?? '') !== undefined) return 'профиль WebView2';
    return parts.length === 1 ? 'TEMP' : 'подпапка TEMP';
  }
  // В снимке три корня. За пределами TEMP и LOCALAPPDATA остаётся APPDATA.
  const relative = path.relative(local, file).split(path.sep).join('/');
  if (!file.startsWith(local + path.sep)) {
    return recentArea(file);
  }
  if (/^Rhizomind(?:\/|$)/i.test(relative)) return 'профиль редактора';
  if (/^D3DSCache(?:\/|$)/i.test(relative)) return 'кэш графики';
  if (/^Microsoft\/(?:OneAuth|Credentials|TokenBroker)(?:\/|$)/i.test(relative)) return 'авторизация Windows';
  if (/^Microsoft\/(?:Windows\/)?PowerShell(?:\/|$)/i.test(relative)) return 'PowerShell';
  if (/^Microsoft\/Windows(?:\/|$)/i.test(relative)) return 'компоненты Windows';
  return 'Local';
}

function fileIssues(before: Snapshot, after: Snapshot, local: string, temp: string, live: ReadonlySet<number>, current?: string) {
  let unexpected = 0;
  const counts = new Map<string, number>();
  function record(file: string, operation: 'создание' | 'изменение' | 'удаление') {
    const kind = file.endsWith(path.sep) ? 'каталог' : 'файл';
    const group = [changeArea(file, local, temp), kind, operation].join(', ');
    counts.set(group, (counts.get(group) ?? 0) + 1);
    unexpected++;
  }
  for (const [file, stamp] of after) {
    if (before.get(file) === stamp || (current && file.startsWith(current + path.sep))) continue;
    const added = !before.has(file);
    if (!accounted(local, file, added, false)) record(file, added ? 'создание' : 'изменение');
  }
  for (const file of before.keys()) {
    if (after.has(file)) continue;
    // Уборка целой папки, не одноимённого файла или части действующего профиля.
    const name = path.relative(temp, file).split(path.sep, 1)[0] ?? '';
    const pid = profileOwner(name);
    const dir = path.join(temp, name) + path.sep;
    if (pid !== undefined && !live.has(pid) && before.get(dir) === 'dir' && !after.has(dir)) continue;
    if (!accounted(local, file, false, true)) record(file, 'удаление');
  }
  if (unexpected) {
    const phase = current ? 'при работе' : 'после выхода';
    const summary = [...counts.keys()].sort().map((group) => group + ' = ' + counts.get(group)).join(' | ');
    return 'Неучтённые изменения ' + phase + ' (' + unexpected + ') — ' + summary;
  }
}

function checkFiles(before: Snapshot, sample: Snapshot, local: string, temp: string, live: ReadonlySet<number>,
  current?: string, after?: Snapshot, recent?: RecentSamples) {
  // Оба исходных сравнения обязательны. Проверяем также возврат к старому
  // состоянию, если Recent успел измениться до непосредственного запуска.
  const issues = [fileIssues(before, sample, local, temp, live, current) ??
    (recent && fileIssues(recent.launch, recent.during, local, temp, live, current))];
  if (after) issues.push(fileIssues(before, after, local, temp, live) ??
    (recent && fileIssues(recent.launch, recent.after, local, temp, live)));
  const message = issues.filter(Boolean).join(' | ');
  if (message) throw new Error(message);
}

function checkRegistry(before: RegExport, after: RegExport, name: string) {
  if (!before.size || !after.size) throw new Error('Пустая выгрузка HKCU');
  // Обратная разница возвращает прежние данные заменённых значений и целиком удалённых ключей.
  const changes = [...diffRegistry(before, after), ...diffRegistry(after, before)];
  const { violations } = checkRegistryChanges(changes, { app: ['rhizomind', name], data: [] });
  if (violations.length) throw new Error('Неучтённые изменения HKCU');
}

const webview = (p: ProcessInfo) => p.Name.toLowerCase() === 'msedgewebview2.exe';

function dataFolder(p: ProcessInfo) {
  const match = /(?:^|\s)--user-data-dir=(?:"([^"]+)"|([^\s"]+))(?=\s|$)/i.exec(p.CommandLine ?? '');
  return match?.[1] ?? match?.[2];
}

function survivors(known: ProcessInfo[], all: ProcessInfo[], data: string) {
  // У позднего процесса уже мог исчезнуть родитель. В этом случае известна
  // либо точная папка этого запуска, либо связь с ранее замеченным процессом.
  const matching = all.filter((p) => {
    const folder = dataFolder(p);
    return webview(p) && folder && path.win32.relative(folder, data) === '';
  });
  const alive = new Set<number>();
  for (const parent of [...known, ...matching]) {
    const now = all.find((p) => p.ProcessId === parent.ProcessId);
    let candidates = all;
    if (now && sameInstance(parent, now)) {
      alive.add(now.ProcessId);
    } else {
      // При переиспользовании PID старый потомок мог пережить родителя.
      // Учитываем лишь его прямых детей, созданных до появления нового владельца PID.
      candidates = [parent, ...all.filter((p) => {
        if (!now || p.ParentProcessId !== parent.ProcessId) return true;
        if (!p.Created || !now.Created) throw new Error('Не определено время создания процесса');
        return BigInt(p.Created) < BigInt(now.Created);
      })];
    }
    // descendants отсеивает процессы, появившиеся раньше своего предполагаемого родителя.
    for (const child of descendants(parent, candidates)) alive.add(child.ProcessId);
  }
  return all.filter((p) => alive.has(p.ProcessId));
}

function remember(known: ProcessInfo[], seen: ProcessInfo[]) {
  if (seen.some((p) => /--remote-debugging-(?:port|pipe)/.test(p.CommandLine ?? ''))) {
    throw new Error('Обнаружен процесс с отладкой');
  }
  for (const p of seen) if (!known.some((old) => sameInstance(old, p))) known.push(p);
}

function browserFor(pid: number, known: ProcessInfo[], all: ProcessInfo[]) {
  const main = all.find((p) => p.ProcessId === pid);
  if (!main) return;
  if (known[0] && !sameInstance(known[0], main)) throw new Error('Сменился процесс стенда');
  const tree = descendants(main, all);
  remember(known, [main, ...tree]);
  const browsers = tree.filter((p) => p.ParentProcessId === pid && webview(p) &&
    descendants(p, tree).some((child) => webview(child) && /(?:^|\s)--type=renderer(?:\s|$)/.test(child.CommandLine ?? '')));
  if (browsers.length === 1) return browsers[0];
}

async function waitForBrowser(pid: number, known: ProcessInfo[], exit: Promise<number | null>) {
  const deadline = Date.now() + 30_000;
  const stopped = exit.then(() => { throw new Error('Окно закрылось при запуске'); });
  while (Date.now() < deadline) {
    await Promise.race([pause(250), stopped]);
    const browser = browserFor(pid, known, processes());
    if (browser) return browser;
  }
  throw new Error('WebView2 не начал отрисовку за 30 с');
}

function registry(dir: string) {
  const file = path.join(dir, 'snapshot.reg');
  try {
    exportRegistry(file);
    return parseRegExport(readFileSync(file).toString('utf16le'));
  } finally {
    rmSync(file, { force: true });
  }
}

function folder(name: string) {
  const dir = process.env[name];
  if (!dir) throw new Error('Не задана папка ' + name);
  try { return realpathSync.native(dir); }
  catch (error) { throw metadataError('профиля', error); }
}

test.skipIf(process.platform !== 'win32')('автономный EXE — следы в профиле, кэше, TEMP и HKCU', async () => {
  const local = folder('LOCALAPPDATA');
  const temp = folder('TEMP');
  const roaming = folder('APPDATA');
  const roots = [local, roaming];
  if (!roots.some((dir) => temp.startsWith(dir + path.sep))) roots.push(temp);
  mkdirSync(workDir, { recursive: true });
  const dir = mkdtempSync(path.join(workDir, 'trace-'));
  try {
    const exe = unpackCheckedGraph(path.join(dir, 'app'));
    const profile = path.join(local, 'Rhizomind');
    const exists = existsSync(profile);
    let touched = false;
    const watcher = watch(exists ? profile : local, (_, name) => {
      if (name === null || exists || name.toLowerCase() === 'rhizomind') touched = true;
    });
    try {
      const start = recentSnapshot(roaming);
      const live = new Set(processes().map((p) => p.ProcessId));
      const control = recentSnapshot(roaming);
      const initialRegistry = registry(dir);
      const before = snapshot(roots);
      const launch = recentSnapshot(roaming);
      const app = spawn(exe, [], { stdio: 'ignore', cwd: path.dirname(exe) });
      const exit = new Promise<number | null>((resolve, reject) => {
        app.once('exit', resolve);
        app.once('error', reject);
      });
      const pid = app.pid;
      if (!pid) {
        await exit;
        throw new Error('Стенд не запущен');
      }
      live.add(pid);
      const known: ProcessInfo[] = [];
      let closing = false;
      const closeWindow = async () => {
        closing = true;
        requestClose(pid, exe);
        expect(await Promise.race([exit, pause(40_000, 'timeout', { ref: false })])).toBe(0);
      };
      try {
        const browser = await waitForBrowser(pid, known, exit);
        const data = readdirSync(temp, { withFileTypes: true }).filter((entry) =>
          entry.isDirectory() && profileOwner(entry.name) === pid && !before.has(path.join(temp, entry.name) + path.sep));
        if (data.length !== 1 || !data[0]) throw new Error('Нет отдельного профиля WebView2');
        const current = path.join(temp, data[0].name);
        const cmd = browser.CommandLine ?? '';
        const actual = dataFolder(browser);
        const expected = path.join(current, 'EBWebView');
        // TEMP может быть записан в короткой форме 8.3. Не разрешаем по команде
        // процесса посторонний путь, в том числе сетевой.
        const original = path.join(process.env.TEMP ?? temp, data[0].name, 'EBWebView');
        if (!actual || (path.relative(expected, actual) && path.relative(original, actual)) ||
          realpathSync.native(actual) !== expected) {
          throw new Error('Неверная папка WebView2');
        }
        for (const flag of ['--disable-background-networking', '--no-proxy-server', '--disable-component-update',
          '--no-pings', '--host-resolver-rules="MAP * ~NOTFOUND"', '--edge-webview-disable-crash-reporting=1']) {
          expect(cmd.includes(flag), flag).toBe(true);
        }
        const during = snapshot(roots);
        // Пока шёл снимок диска, могли появиться новые процессы.
        const latest = browserFor(pid, known, processes());
        if (!latest || !sameInstance(browser, latest)) throw new Error('Сменился процесс WebView2');
        await closeWindow();
        expect(existsSync(current), 'Осталась временная папка WebView2').toBe(false);
        const deadline = Date.now() + 30_000;
        for (;;) {
          const remaining = survivors(known, processes(), actual);
          if (!remaining.length) break;
          remember(known, remaining);
          if (Date.now() > deadline) throw new Error('Процессы движка не завершились');
          await pause(500);
        }
        const after = snapshot(roots);
        const root = path.join(roaming, 'Microsoft', 'Windows', 'Recent');
        const recent = { launch, during: recentPart(root, during), after: recentPart(root, after) };
        console.info('Изменения файлов Recent', recentSummary(root, start, control, launch, recent.during, recent.after));
        checkRegistry(initialRegistry, registry(dir), data[0].name);
        expect(touched, 'Изменился профиль редактора').toBe(false);
        checkFiles(before, during, local, temp, live, current, after, recent);
      } finally {
        // При падении проверки дать приложению убрать временный профиль.
        const running = () => app.exitCode === null && app.signalCode === null;
        if (!closing && running()) await closeWindow().catch(() => undefined);
        if (running()) {
          app.kill();
          await exit;
        }
      }
    } finally {
      watcher.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
