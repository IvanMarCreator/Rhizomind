import { expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { evidence, summarizeBlocks } from './relink-blocks.ts';
import { phaseNames } from './rust-relink-profile.ts';

it('сохраняет открытым вопрос о причине при неполном комплекте либо отсутствии исторической задержки', () => {
  expect(evidence([700, 900, 1_000])).toMatchObject({ complete: false, comparable: false });
  expect(evidence(Array<number>(9).fill(1_999))).toMatchObject({ complete: true, over2s: 0, comparable: false });
  expect(evidence([2_000, 2_100, ...Array<number>(7).fill(1_500)])).toMatchObject({ over2s: 1, atLeast5s: 0, comparable: true });
  expect(evidence([2_000, 5_585, ...Array<number>(7).fill(1_500)])).toMatchObject({ over2s: 1, atLeast5s: 1, comparable: true });
  expect(evidence(Array<number>(9).fill(5_100))).toMatchObject({ atMost2s: 0, comparable: false });
});

it('не переносит числа между блоками и сохраняет превышения, неудавшийся прогон и пропущенный образец', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rz-joined-summary-'));
  try {
    for (const block of [1, 2, 3]) {
      const perf = path.join(dir, `block-${block}`, 'perf');
      mkdirSync(perf, { recursive: true });
      const windowMs = block === 1 ? 1_200 : 5_600;
      writeFileSync(path.join(perf, 'links-win32-10000.json'), JSON.stringify({
        complete: block !== 3, completedRuns: block === 3 ? 1 : 3,
        summaries: [{ id: 'rename', limitMs: 2000, median: windowMs, pass: windowMs <= 2000, perRepeat: Array(3).fill(windowMs) }],
      }));
      for (const run of [1, 2, 3]) {
        const sample = block === 3 ? 7 : (block - 1) * 3 + run;
        const phases = Object.fromEntries(phaseNames.map((name) => [name, [100, 80, 2]]));
        const rust = { sample, total_ms: windowMs - 8, updated_start_ms: windowMs - 10, updated_end_ms: windowMs - 9, phases };
        writeFileSync(path.join(perf, `rename-phases-${run}.json`), JSON.stringify({
          block, run, canonicalMs: windowMs,
          windowPhases: { click: 7, successDom: windowMs + 2, frame: windowMs + 7 },
          transport: { dropped: 0, rust: [rust], spans: [['command', 'entry_rename', 8, windowMs + 3], ['event', 'links:updated', windowMs, windowMs + 1]] },
        }));
      }
    }
    const result = summarizeBlocks(dir, ['success', 'failure', 'failure']);
    expect(result.blocks.map((b) => [b.outcome, b.renameMedianMs, b.renamePassed, b.runs.length])).toEqual([
      ['success', 1200, true, 3], ['failure', 5600, false, 3], ['failure', null, null, 1],
    ]);
    expect(result.evidence).toMatchObject({ complete: false, comparable: false, atLeast5s: 4 });
    for (const block of [1, 2, 3]) {
      for (const run of [1, 2, 3]) {
        const file = path.join(dir, `block-${block}/perf/rename-phases-${run}.json`);
        const sample = JSON.parse(readFileSync(file, 'utf8'));
        if (run === 1) sample.transport.dropped = 1;
        if (run === 2) sample.windowPhases.successDom = null;
        if (run === 3) sample.canonicalMs += 1;
        writeFileSync(file, JSON.stringify(sample));
      }
    }
    expect(summarizeBlocks(dir, ['failure', 'failure', 'failure']).evidence).toMatchObject({
      complete: false, comparable: false, atMost2s: 0, over2s: 0, atLeast5s: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
