import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { watchVaultEvents } from './vault-events.ts';

describe.skipIf(process.platform !== 'win32')('события имён в тестовом хранилище Windows', () => {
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
