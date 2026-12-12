import { expect, it } from 'vitest';
import { checkedRustProfile, phaseNames } from './rust-relink-profile.ts';
import { endProfile, measureCommand, startProfile } from './relink-profile.ts';

function fixture() {
  return {
    sample: 4, total_ms: 1_800, updated_start_ms: 1_791, updated_end_ms: 1_795,
    phases: Object.fromEntries(phaseNames.map((name) => [name, [1, 11, 11]])),
  };
}

it('принимает только согласованный набор чисел и переводит итог Rust отдельно от времени окна', () => {
  const profile = fixture();
  expect(checkedRustProfile(profile)).toEqual(profile);
  for (const extra of [{ path: 'чужой текст' }, { phases: { ...profile.phases, 'лишняя метка': [1, 2, 3] } },
    { sample: 0 }, { sample: 10 }, { total_ms: Number.NaN }, { updated_start_ms: 2_000 },
    { phases: { ...profile.phases, 'file.read': [1, 2, 3] } }]) {
    expect(checkedRustProfile({ ...profile, ...extra })).toBeNull();
  }
});

it('берёт техническое поле именно из настоящего ответа и сохраняет исходный Promise со всеми данными приложения', async () => {
  startProfile();
  const sample = fixture();
  const result = { path: ['Закрытая заметка.md'], relink_profile: sample };
  const promise = Promise.resolve(result);
  expect(measureCommand('entry_rename', () => promise)).toBe(promise);
  expect(await promise).toBe(result);
  const recording = endProfile();
  expect(recording?.rust).toEqual([sample]);
  expect(JSON.stringify(recording)).not.toContain('Закрытая');
});

it('не выдаёт отсутствующий этап за ноль и не принимает несогласованные часы', () => {
  const sample = fixture();
  delete sample.phases['journal.start_io'];
  expect(checkedRustProfile(sample)).toBeNull();
  expect(checkedRustProfile({ ...fixture(), updated_end_ms: 1_000 })).toBeNull();
});
