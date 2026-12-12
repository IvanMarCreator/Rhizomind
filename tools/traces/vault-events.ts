import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

interface VaultEvents {
  seen: string[];
  appeared: string[];
}

async function within<T>(operation: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(what)), 15_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** События имён со всего хранилища. Опрос UI и снимки не блокируют наблюдатель. */
export async function watchVaultEvents(root: string) {
  const marker = `.trace-${randomUUID()}`;
  const stopFile = path.join(root, `${marker}-stop`);
  const script = readFileSync(path.join(import.meta.dirname, 'vault-events.ps1'), 'utf8');
  const run = promisify(execFile)('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    env: { ...process.env, RHIZOMIND_TRACE_WATCH_ROOT: root, RHIZOMIND_TRACE_WATCH_MARKER: marker },
    encoding: 'utf8',
  });
  const child = run.child;
  if (!child.stdout) {
    child.kill();
    await run;
    throw new Error('Недоступен вывод наблюдателя хранилища');
  }
  const output = createInterface({ input: child.stdout });
  try {
    const [ready] = await within(Promise.race([
      once(output, 'line'),
      run.then((): never => { throw new Error('Наблюдатель завершился до готовности'); }),
    ]), 'Наблюдатель не получил начальное событие');
    if (ready !== 'ready') throw new Error(`Неожиданный ответ наблюдателя: ${String(ready)}`);
  } catch (error) {
    child.kill();
    output.close();
    throw error;
  }
  return {
    async finish(): Promise<VaultEvents> {
      try {
        // Конечная метка попадает в ту же очередь после всех действий приложения.
        writeFileSync(stopFile, '', { flag: 'wx' });
        const { stdout } = await within(run, 'Наблюдатель не получил конечное событие');
        // Первая строка была подтверждением готовности, за ней — итоговый JSON.
        return JSON.parse(stdout.slice(stdout.indexOf('\n') + 1)) as VaultEvents;
      } finally {
        child.kill();
        rmSync(stopFile, { force: true });
      }
    },
    stop: () => child.kill(),
  };
}
