import { item } from './ui/item.ts';
import { expect, it } from 'vitest';
import { percentile95, summarize, type Attempt, type Variant } from './ui/measure.ts';
import { runSeries, type Clock, type Slot, type RunState } from './ui/series.ts';

function timed(pair: number, variant: Variant, motion = 34000): Attempt {
  const times = [1000000, ...Array<number>(240).fill(motion), ...Array<number>(10).fill(100000)];
  times[1] = 250000;
  return { volume: 10000, pair, variant, order: (pair % 2 === 1) === (variant === 'A') ? 1 : 2,
    phase: 'timed', status: 'ok', times };
}

function five(b = 30600) {
  const extra = (variant: Variant, phase: 'warmup'|'audit'): Attempt =>
    ({...timed(1,variant), phase, pair:phase === 'warmup' ? 0 : 6});
  return [extra('A','warmup'), extra('B','warmup'),
    ...[1,2,3,4,5].flatMap((pair) => [timed(pair, 'A'), timed(pair, 'B', b)]),
    extra('A','audit'), extra('B','audit')];
}

it('итог требует прогрева и завершённой сверки каждого исправного варианта', () => {
  expect(summarize(five().slice(1)).winner).toBeNull();
  expect(summarize(five().slice(0, -1)).winner).toBeNull();
  expect(summarize(five().slice(2, -2)).winner).toBeNull();
  for (const i of [0, 1, 12, 13]) {
    const partial = five();
    item(partial, i).times = [];
    expect(summarize(partial).winner).toBeNull();
    const corrupt = five();
    item(corrupt, i).times[1] = NaN;
    expect(summarize(corrupt).winner).toBeNull();
    const duplicate = five();
    duplicate.push(item(duplicate, i));
    expect(summarize(duplicate).winner).toBeNull();
    const wrongPair = five();
    item(wrongPair, i).pair = 3;
    expect(summarize(wrongPair).winner).toBeNull();
    const wrongOrder = five();
    item(wrongOrder, i).order = i % 2 ? 1 : 2;
    expect(summarize(wrongOrder).winner).toBeNull();
  }
});

it('границы четырёх показателей и преимущество 10 процентов', () => {
  expect(percentile95(Array.from({length:60}, (_,i) => i + 1))).toBe(57);
  const accepted = summarize(five());
  expect(accepted.winner).toBe('B');
  expect(accepted.A.medians).toEqual({first:1000000, motion:34000, filters:100000, pause:250000});
  expect(summarize(five(30601)).winner).toBe('A');
  expect(summarize(five().slice(0, 11)).winner).toBeNull();
  for (const metric of ['first', 'motion', 'filters', 'pause']) {
    const list = five();
    for (const [i, attempt] of list.entries()) {
      if (attempt.variant !== 'A') continue;
      if (metric === 'first') attempt.times[0] = 1000001;
      if (metric === 'motion') attempt.times.fill(34001, 181, 241);
      if (metric === 'filters') attempt.times[249] = 100001;
      if (metric === 'pause' && i === 2) attempt.times[1] = 250001;
    }
    expect(summarize(list).A.status).toBe('slow');
    expect(summarize(list).winner).toBe('B');
  }
});

it('медиана пяти, пропуски, ошибка обоих и раздельные объёмы', () => {
  const list = five();
  [900, 1000001, 800, 1200000, 500].forEach((us, i) => { item(list, 2*i + 2).times[0] = us; });
  expect(summarize(list).A.medians?.first).toBe(900);
  expect(summarize(list.map((a) => ({ ...a, volume: 50000 }))).winner).toBeNull();
  expect(summarize(list).winner).toBe('B');
  for (const a of list) a.times[3] = 250001;
  expect(summarize(list).winner).toBeNull();
  for (const malformed of [[], [0], Array(251).fill(NaN), Array(251).fill(-1), Array(251).fill(2.5)]) {
    const attempts = five();
    item(attempts, 2).times = malformed;
    expect(summarize(attempts).winner).toBeNull();
  }
  const missing = five();
  delete item(missing, 2).times[10];
  expect(summarize(missing).winner).toBeNull();
});

function harness(unsupported?: Variant) {
  let now = 0;
  let environment: 'ok'|'blur'|'reset' = 'ok';
  const frames = new Set<() => void>();
  const timers = new Set<() => void>();
  const clock: Clock = {
    now: () => now,
    frame: (fn) => { frames.add(fn); return () => {frames.delete(fn);}; },
    timer: (fn) => { timers.add(fn); return () => {timers.delete(fn);}; },
  };
  const passes: { slot: Slot; steps: number[]; disposed: number; fail: (reason:string) => void }[] = [];
  let state: RunState = 'running';
  const controller = runSeries(10000, {
    clock, environment: () => environment,
    before: () => {},
    open(slot, fail) {
      const pass = {slot, steps: [] as number[], disposed: 0, fail};
      passes.push(pass);
      if (unsupported === slot.variant) fail('Контекст недоступен');
      return { draw(index) { pass.steps.push(index); }, dispose() {pass.disposed++;} };
    },
    changed(next) { state = next; },
  });
  function fire(queue: Set<() => void>, ms: number) {
    now += ms;
    const cb = [...queue][0];
    if (!cb) throw new Error('Нет запрошенного события');
    queue.delete(cb);
    cb();
  }
  function tick(ms = 15) { fire(frames, ms); }
  function until(ready: () => boolean) {
    for (let i = 0; i < 5000 && !ready(); i++) tick();
    expect(ready()).toBe(true);
  }
  return { controller, passes, frames, timers, tick, until, status: () => state,
    timer: (ms: number) => fire(timers, ms),
    change: (value: typeof environment) => {environment = value;},
    finish: () => until(() => state !== 'running') };
}

it('pairedRuns', () => {
  const run = harness();
  run.finish();
  expect(run.status()).toBe('complete');
  expect(run.passes.map((p) => p.slot.variant).join('')).toBe('ABABB AABB AABAB'.replaceAll(' ', ''));
  expect(run.passes.map((p) => p.slot.phase)).toEqual(['warmup','warmup', ...Array(10).fill('timed'), 'audit','audit']);
  for (const pass of run.passes) {
    expect(pass.steps).toEqual(Array.from({length:251}, (_,i) => i - 1));
    expect(pass.disposed).toBe(1);
  }
  const summary = summarize(run.controller.attempts);
  expect(summary.A.medians?.motion).toBe(15000);
  expect(summary.winner).toBe('A');
  expect(run.timers.size + run.frames.size).toBe(0);
});

it('нечисловой результат и расхождение общего сценария не дают выбора', () => {
  const run = harness();
  run.until(() => run.passes.length === 3);
  run.tick(NaN);
  expect(run.status()).toBe('invalid');
  const replay = harness();
  replay.until(() => replay.passes.length === 14);
  replay.controller.invalidate('Потеряно ребро');
  expect(summarize(replay.controller.attempts).winner).toBeNull();
  expect(replay.status()).toBe('invalid');
});

it('отказ прогрева Б и поздний ответ не изменяют пять исправных повторов А', () => {
  const run = harness('B');
  run.finish();
  expect(run.passes.filter((p) => p.slot.variant === 'B')).toHaveLength(1);
  item(run.passes, 0).fail('запоздалый сигнал');
  const summary = summarize(run.controller.attempts);
  expect(summary.B.status).toBe('failed');
  expect(summary.A.runs).toHaveLength(5);
  expect(summary.winner).toBe('A');
});

it('самостоятельная отсечка строго после 5 секунд, с учётом фокуса', () => {
  const run = harness();
  run.until(() => run.passes.length === 1);
  run.timer(5000);
  expect(item(run.passes, 0).disposed).toBe(0);
  run.timer(0.001);
  expect(run.controller.attempts[0]?.status).toBe('failed');
  run.finish();
  expect(summarize(run.controller.attempts).winner).toBe('B');
  const lost = harness();
  lost.until(() => lost.passes.length === 1);
  lost.change('blur');
  lost.timer(5001);
  expect(lost.status()).toBe('interrupted');
  expect(lost.controller.attempts[0]?.status).toBe('interrupted');
});

it('повтор прерванной пары целиком, остановка и кадр старой серии', () => {
  const run = harness();
  run.until(() => run.passes.length === 4);
  const previous = item([...run.frames], 0);
  run.change('blur');
  run.tick(5001);
  expect(run.status()).toBe('interrupted');
  run.change('ok');
  run.controller.resume();
  previous();
  run.finish();
  expect(run.passes.slice(2, 6).map((p) => p.slot.variant)).toEqual(['A','B','A','B']);
  const result = summarize(run.controller.attempts);
  expect(result.A.runs).toHaveLength(5);
  expect(result.B.runs).toHaveLength(5);
  const cancelled = harness();
  cancelled.until(() => cancelled.passes.length === 13);
  const stale = item([...cancelled.frames], 0);
  cancelled.controller.stop();
  stale();
  expect(cancelled.status()).toBe('cancelled');
  expect(summarize(cancelled.controller.attempts).winner).toBeNull();
  expect(cancelled.frames.size + cancelled.timers.size).toBe(0);
});

it('смена размера, темы или масштаба требует нового объёма', () => {
  const run = harness();
  run.until(() => run.passes.length === 5);
  run.change('reset');
  run.tick();
  run.controller.resume();
  expect(run.status()).toBe('reset');
  expect(summarize(run.controller.attempts).winner).toBeNull();
});

it('самостоятельная отсечка охватывает ожидание самого первого кадра, но не добавляет его время к показу', () => {
  const delayed = harness();
  delayed.tick(5001);
  expect(delayed.controller.attempts[0]?.status).toBe('failed');
  expect(delayed.passes).toHaveLength(0);
  const lost = harness();
  lost.change('blur');
  lost.timer(5001);
  expect(lost.status()).toBe('interrupted');
  const late = harness();
  late.timer(5000);
  expect(late.controller.attempts).toHaveLength(0);
  late.timer(0.001);
  expect(late.controller.attempts[0]?.status).toBe('failed');
  late.finish();
  expect(summarize(late.controller.attempts).winner).toBe('B');
  const normal = harness();
  normal.tick(5000);
  normal.finish();
  expect(normal.controller.attempts[0]?.times[0]).toBe(15000);
});

it('потеря контекста в середине таймера прерывает только Б и не дублирует его отказ', () => {
  const run = harness();
  run.until(() => run.passes.length === 4 && item(run.passes, 3).steps.length === 215);
  const broken = item(run.passes, 3);
  broken.fail('Потеря контекста');
  broken.fail('Старый отказ');
  run.finish();
  const summary = summarize(run.controller.attempts);
  expect(summary.winner).toBe('A');
  expect(summary.A.runs).toHaveLength(5);
  expect(summary.attempts.filter((a) => a.status === 'failed')).toHaveLength(1);
  expect(summary.attempts[3]?.reason).toBe('Потеря контекста');
  expect(broken.disposed).toBe(1);
});
