import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';

export interface ProcessInfo {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  CommandLine: string | null;
  Created: string | null;
}

export type RunCommand = (command: string, args: string[], options: ExecFileSyncOptions) => string | Buffer;

export function processes(run: RunCommand = execFileSync): ProcessInfo[] {
  // Windows PowerShell сериализует DateTime в JSON с точностью до миллисекунд.
  // Передаём полное время создания из CIM десятичной строкой (FILETIME).
  const query = [
    'Get-CimInstance Win32_Process -ErrorAction Stop',
    'Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{Name="Created";Expression={if ($null -ne $_.CreationDate) { $_.CreationDate.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture) }}}',
    'ConvertTo-Json -Compress',
  ].join(' | ');
  const out = run('powershell', ['-NoProfile', '-NonInteractive', '-Command', query], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out.toString()) as ProcessInfo[];
}

function created(p: ProcessInfo): bigint {
  if (!p.Created || !/^[1-9]\d*$/.test(p.Created)) {
    throw new Error(`Не удалось прочитать CreationDate процесса ${p.ProcessId} ${p.Name}`);
  }
  return BigInt(p.Created);
}

export function sameInstance(a: ProcessInfo, b: ProcessInfo): boolean {
  return a.ProcessId === b.ProcessId && created(a) === created(b);
}

export function descendants(root: ProcessInfo, all: ProcessInfo[]): ProcessInfo[] {
  if (!all.some((p) => sameInstance(root, p))) {
    throw new Error(`В снимке отсутствует исходный процесс ${root.ProcessId} ${root.Name}`);
  }
  const tree: ProcessInfo[] = [];
  const queue = [root];
  const seen = new Set([root.ProcessId]);
  for (const parent of queue) {
    const parentCreated = created(parent);
    for (const p of all) {
      if (p.ParentProcessId !== parent.ProcessId || seen.has(p.ProcessId)) continue;
      // Windows сохраняет ParentProcessId после выхода родителя. Его PID
      // мог получить новый процесс, созданный позже «потомка».
      if (created(p) < parentCreated) continue;
      seen.add(p.ProcessId);
      tree.push(p);
      queue.push(p);
    }
  }
  return tree;
}

export function livingInstances(engine: ProcessInfo[], all: ProcessInfo[]): ProcessInfo[] {
  return engine.filter((e) => all.some((p) => sameInstance(e, p)));
}
