import { afterEach, expect, it, vi } from 'vitest';
import { endProfile, measureCommand, measureEvent, startProfile } from './relink-profile.ts';

afterEach(() => { endProfile(); vi.restoreAllMocks(); });

it('записывает начало и ответ исходного Promise, синхронное время обработчика и только имена операций', async () => {
  let now = 5;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  startProfile();
  let finish!: (value: string) => void;
  const original = new Promise<string>((resolve) => { finish = resolve; });
  expect(measureCommand('entry_rename', () => original)).toBe(original);
  now = 23;
  measureEvent('links:updated', () => { now = 24; });
  expect(() => measureEvent('note:changed', () => { throw new Error('отказ'); })).toThrow('отказ');
  now = 51;
  finish('частное имя заметки');
  await original;
  const report = JSON.stringify(endProfile());
  expect(report).toContain('["command","entry_rename",5,51]');
  expect(report).toContain('["event","links:updated",23,24]');
  expect(report).not.toContain('частное');
  expect(report).not.toContain('отказ');
});

it('последующий замер не наследует ответ команды предыдущего повтора', async () => {
  startProfile();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  measureCommand('tree_list', () => pending);
  endProfile();
  startProfile();
  finish();
  await pending;
  expect(endProfile()).toEqual({ spans: [], dropped: 0 });
});

it('обработчик сохраняет своё обычное значение и тот же Promise', () => {
  startProfile();
  const promise = Promise.resolve(17);
  expect(measureEvent('links:updated', () => 17)).toBe(17);
  expect(measureEvent('note:changed', () => promise)).toBe(promise);
});
