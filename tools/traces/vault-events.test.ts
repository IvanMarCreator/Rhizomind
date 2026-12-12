import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { watchVaultEvents } from './vault-events.ts';

describe.skipIf(process.platform !== 'win32')('события имён в тестовом хранилище Windows', () => {
  it('учитывает ранее созданный файл, даже если Wait-Event сначала вернул конечную метку', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'rz-trace-'));
    try {
      const script = readFileSync(path.join(import.meta.dirname, 'vault-events.ps1'), 'utf8');
      // Воспроизводим порядок выдачи реальных событий NTFS. Файл к этому моменту уже удалён.
      const stopFirst = String.raw`
        function Wait-Event {
          if (++$script:calls -ne 2) { return Microsoft.PowerShell.Utility\Wait-Event }
          $file = Join-Path $env:RHIZOMIND_TRACE_WATCH_ROOT 'short-lived'
          [IO.File]::WriteAllText($file, 'test')
          [IO.File]::Delete($file)
          [IO.File]::WriteAllText((Join-Path $env:RHIZOMIND_TRACE_WATCH_ROOT 'test-stop'), '')
          do {
            $end = Get-Event | Where-Object { $_.SourceEventArgs.Name -eq 'test-stop' }
          } until ($end)
          return $end
        }
      `;
      const output = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', stopFirst + script], {
        env: { ...process.env, RHIZOMIND_TRACE_WATCH_ROOT: root, RHIZOMIND_TRACE_WATCH_MARKER: 'test' },
        encoding: 'utf8', windowsHide: true, timeout: 15_000,
      });
      const events = JSON.parse(output.slice(output.indexOf('\n') + 1)) as { appeared: string[] };
      expect(events.appeared).toEqual(['short-lived']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(['.rhizomind', 'Соседняя папка', null])('реальное появление журнала: %s', async (folder) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'rz-trace-'));
    try {
      const watcher = await watchVaultEvents(root);
      try {
        // Пока основной поток занят, файл появляется под новым именем и сразу исчезает.
        mkdirSync(path.join(root, '.rhizomind'));
        const index = path.join('.rhizomind', 'index.db');
        writeFileSync(path.join(root, index), 'индекс');
        if (folder) {
          mkdirSync(path.join(root, folder), { recursive: true });
          const temp = path.join(root, '.rhizomind', 'временный');
          const target = path.join(root, folder, 'link-update.json');
          writeFileSync(temp, 'план');
          renameSync(temp, target);
          unlinkSync(target);
        }
        const events = await watcher.finish();
        expect(events.appeared).toContain(index);
        const actual = folder ? [path.join(folder, 'link-update.json')] : [];
        for (const paths of [events.appeared, events.seen]) {
          expect(paths.filter((p) => path.basename(p) === 'link-update.json')).toEqual(actual);
        }
      } finally {
        watcher.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);
});
