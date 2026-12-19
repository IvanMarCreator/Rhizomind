// Временная диагностика запуска PowerShell на двух одноразовых Windows VM.
// Не участвует в допуске. В журнал идут только фиксированные категории и числа.
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { descendants, type ProcessInfo } from '../../tools/traces/processes.ts';

type Method = 'idle' | 'default' | 'hidden' | 'pwsh';
type Snapshot = Map<string, string>;

function setup() {
  const env = process.env;
  const order = process.argv[2];
  if (process.platform !== 'win32' || env.GITHUB_ACTIONS !== 'true' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'Windows' ||
    env.GITHUB_REPOSITORY !== 'IvanMarCreator/Rhizomind' || env.GITHUB_EVENT_NAME !== 'push' ||
    env.GITHUB_REF !== 'refs/heads/codex/graph-04-webview-lab' || env.RHIZOMIND_RECENT_EXPERIMENT !== 'G6' ||
    process.argv.length !== 3 || (order !== 'forward' && order !== 'reverse')) throw new Error();
  const profile = env.USERPROFILE;
  if (!profile || !/^[A-Z]:\\Users\\[A-Z0-9_-][A-Z0-9._-]*$/i.test(profile) ||
    env.APPDATA !== path.join(profile, 'AppData', 'Roaming')) throw new Error();
  const methods: Method[] = ['default', 'hidden', 'pwsh'];
  return { roaming: env.APPDATA, methods: order === 'reverse' ? methods.reverse() : methods };
}

function snapshot(roaming: string): Snapshot {
  const files: Snapshot = new Map();
  let root = path.parse(roaming).root;
  for (const part of [...roaming.slice(root.length).split(path.sep), 'Microsoft', 'Windows', 'Recent']) {
    root = path.join(root, part);
    const meta = lstatSync(root, { throwIfNoEntry: false });
    if (!meta && root.startsWith(roaming + path.sep)) return files;
    if (!meta?.isDirectory() || meta.isSymbolicLink()) throw new Error();
  }
  function walk(relative: string) {
    for (const name of readdirSync(path.join(root, relative))) {
      const key = path.join(relative, name);
      const meta = lstatSync(path.join(root, key));
      if (meta.isDirectory() && !meta.isSymbolicLink()) {
        files.set(key + path.sep, 'dir');
        walk(key);
      } else {
        files.set(key, [meta.ino, meta.size, meta.mtimeMs, meta.ctimeMs].join('/'));
      }
    }
  }
  walk('');
  return files;
}

function probe(method: Exclude<Method, 'idle'>) {
  // Тот же запрос, что в tools/traces/processes.ts. Здесь явно перехватываем
  // stderr, иначе execFileSync при ошибке может вывести исходный текст.
  const query = [
    'Get-CimInstance Win32_Process -ErrorAction Stop',
    'Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{Name="Created";Expression={if ($null -ne $_.CreationDate) { $_.CreationDate.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture) }}}',
    'ConvertTo-Json -Compress',
  ].join(' | ');
  const exe = method === 'pwsh' ? 'pwsh' : 'powershell';
  const out = execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', query], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    windowsHide: method !== 'default', timeout: 15_000,
    env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off' },
  });
  const all = JSON.parse(out) as ProcessInfo[];
  const host = all.find((p) => p.ProcessId === process.pid);
  if (!host || host.ParentProcessId !== process.ppid || !host.CommandLine ||
    !descendants(host, all).some((p) => p.ParentProcessId === process.pid &&
      p.Name.toLowerCase() === exe + '.exe' && p.CommandLine)) throw new Error();
}

function changes(before: Snapshot, after: Snapshot) {
  const paths = new Set<string>();
  let created = 0, modified = 0, removed = 0;
  for (const [key, value] of after) {
    if (before.get(key) === value) continue;
    paths.add(key);
    if (before.has(key)) modified++;
    else created++;
  }
  for (const key of before.keys()) if (!after.has(key)) {
    paths.add(key);
    removed++;
  }
  return { paths, created, modified, removed };
}

function counts(delta: ReturnType<typeof changes>, reference: Set<string>) {
  const { created, modified, removed, paths } = delta;
  let custom = 0, automatic = 0, directories = 0, match = 0;
  for (const key of paths) {
    if (key.endsWith(path.sep)) {
      directories++;
      continue;
    }
    if (/^CustomDestinations\\/i.test(key)) custom++;
    if (/^AutomaticDestinations\\/i.test(key)) automatic++;
    if (reference.has(key)) match++;
  }
  return { created, modified, removed, directories, custom, automatic, match };
}

let failure = 'guard';
async function run() {
  const { roaming, methods } = setup();
  const plan: Method[] = ['idle', ...methods.flatMap((method) => [method, method, method]), 'idle'];
  const results = [];
  failure = 'metadata';
  let before = snapshot(roaming);
  for (const method of plan) {
    failure = 'query';
    if (method === 'idle') await pause(1000);
    else probe(method);
    failure = 'metadata';
    const now = snapshot(roaming);
    await pause(1000);
    const later = snapshot(roaming);
    results.push({ method, immediate: changes(before, now), late: changes(now, later) });
    before = later;
  }

  // Совпадения с путями других обычных запусков считаем после всей серии,
  // чтобы сохранить смысл этого счётчика и в обратном порядке.
  failure = 'summary';
  for (const result of results) {
    const reference = new Set(results.filter((row) => row !== result && row.method === 'default')
      .flatMap((row) => [...row.immediate.paths, ...row.late.paths]));
    console.log(JSON.stringify({ method: result.method, immediate: counts(result.immediate, reference),
      late: counts(result.late, reference) }));
  }
}

run().catch(() => {
  console.error('recent-control ' + failure);
  process.exitCode = 1;
});
