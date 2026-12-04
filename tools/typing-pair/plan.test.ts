import { describe, expect, it } from 'vitest';
import { BLOCKS, KEYS, INTERVALS_MS, paired } from './plan.ts';

describe('сравнение ввода на одном Windows-раннере', () => {
  it('каждое условие встречается по два раза на каждом месте, в обе стороны для каждой пары', () => {
    expect(new Set(BLOCKS.map((block) => block.join(''))).size).toBe(6);
    for (const arm of ['A', 'B', 'C']) {
      for (let pos = 0; pos < 3; pos++) expect(BLOCKS.filter((b) => b[pos] === arm)).toHaveLength(2);
      for (const other of ['A', 'B', 'C'].filter((v) => v !== arm)) {
        expect(BLOCKS.filter((b) => b.join('').indexOf(arm) < b.join('').indexOf(other))).toHaveLength(3);
      }
    }
    expect(KEYS).toBe('quick brown fox jump');
    expect(INTERVALS_MS).toHaveLength(KEYS.length - 1);
  });

  it('сравнивает только внутри полного блока, сохраняет направление и разброс', () => {
    expect(paired([{ A: 5, B: 9, C: 7 }, { A: 14, B: 12, C: 15 }], 'B', 'A')).toEqual({
      deltasMs: [4, -2], medianMs: 1, minMs: -2, maxMs: 4, positive: 1,
    });
    expect(() => paired([], 'B', 'A')).toThrow();
  });
});
