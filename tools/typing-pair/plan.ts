import { median } from '../../tests/perf/stats.ts';

export type Arm = 'A' | 'B' | 'C';
// A — 0.1, тот же внешний файл. B — 0.2, индекс обновляет панель.
// C — 0.2, та же панель и те же клавиши, исходный файл хаба в покое.
export const BLOCKS = ['ABC', 'CBA', 'BCA', 'ACB', 'CAB', 'BAC'].map((order) => [...order] as Arm[]);
export const KEYS = 'quick brown fox jump';
// Одинаковое непериодическое расписание не привязывает все клавиши к одной фазе 60 Гц.
export const INTERVALS_MS = [137, 178, 211, 153, 191, 227, 166, 204, 149, 183, 219, 158, 197, 231, 173, 206, 143, 189, 223];

export function paired(blocks: Record<Arm, number>[], current: Arm, reference: Arm) {
  if (!blocks.length) throw new Error('Нет завершённых блоков');
  const deltasMs = blocks.map((block) => block[current] - block[reference]);
  return { deltasMs, medianMs: median(deltasMs), minMs: Math.min(...deltasMs),
    maxMs: Math.max(...deltasMs), positive: deltasMs.filter((d) => d > 0).length };
}
