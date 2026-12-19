import { item } from './item.ts';
import type { Attempt, Variant } from './measure.ts';
import type { Volume } from './scene.ts';

export interface Clock {
  now(): number; // миллисекунды монотонных часов окна
  frame(callback: () => void): () => void;
  timer(callback: () => void, ms: number): () => void;
}
export const browserClock: Clock = {
  now: () => performance.now(),
  frame(callback) {
    const id = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(id);
  },
  timer(callback, ms) {
    const id = setTimeout(callback, ms);
    return () => clearTimeout(id);
  },
};

export type Slot = Pick<Attempt, 'volume' | 'phase' | 'variant' | 'pair' | 'order'>;
export type RunState = 'running' | 'complete' | 'cancelled' | 'interrupted' | 'reset' | 'invalid';
export interface Pass {
  /** Первому показу соответствует -1, следующим действиям — 0..249. */
  draw(index: number): void;
  dispose(): void;
}
interface Hooks {
  clock: Clock;
  environment(): 'ok' | 'blur' | 'reset';
  before(slot: Slot): void;
  open(slot: Slot, fail: (reason: string) => void): Pass;
  changed(state: RunState): void;
}
export interface Series {
  attempts: readonly Attempt[];
  stop(): void;
  resume(): void;
  check(): void;
  invalidate(reason: string): void;
}

function schedule(volume: Volume): Slot[] {
  const slots: Slot[] = [];
  for (let pair = 0; pair <= 6; pair++) {
    const phase = pair === 0 ? 'warmup' : pair === 6 ? 'audit' : 'timed';
    const reverse = pair === 2 || pair === 4;
    slots.push({volume, phase, variant: reverse ? 'B' : 'A', pair, order: 1},
               {volume, phase, variant: reverse ? 'A' : 'B', pair, order: 2});
  }
  return slots;
}

const TIMEOUT_US = 5000000;
const TIMEOUT = 'Нет следующего кадра более пяти секунд';

/** Отмена снимает оба ожидания. Номер поколения защищает от уже поставленных в очередь событий. */
export function runSeries(volume: Volume, hooks: Hooks): Series {
  const {clock} = hooks;
  const now = () => Math.round(clock.now() * 1000);
  const slots = schedule(volume);
  const attempts: Attempt[] = [];
  const excluded = new Set<Variant>();
  let state: RunState = 'running';
  let index = 0;
  let generation = 0;
  let times: number[] = [];
  let pass: Pass | undefined;
  let cancelFrame: (() => void) | undefined;
  let cancelTimer: (() => void) | undefined;

  function change(next: RunState) {
    state = next;
    hooks.changed(next);
  }

  function end(status: Attempt['status'], reason?: string) {
    if (state !== 'running') return;
    const slot = item(slots, index);
    generation++;
    cancelFrame?.();
    cancelTimer?.();
    cancelFrame = cancelTimer = undefined;
    const record: Attempt = {...slot, status, times};
    if (reason) record.reason = reason;
    attempts.push(record);
    times = [];
    const old = pass;
    pass = undefined;
    old?.dispose();
    if (status === 'interrupted') {
      for (const previous of attempts) {
        if (previous.pair === slot.pair && previous.status === 'ok') previous.status = 'interrupted';
      }
      index -= slot.order - 1;
      change(status);
    } else if (status === 'ok' || status === 'failed') {
      if (status === 'failed') excluded.add(slot.variant);
      index++;
      next();
    } else change(status);
  }

  function check() {
    const context = hooks.environment();
    if (context === 'reset') {
      if (state === 'interrupted') change('reset');
      else end('reset', 'Изменились размер, тема или масштаб');
    } else if (context === 'blur') end('interrupted', 'Окно скрыто или потеряло фокус');
  }

  function next() {
    while (index < slots.length && excluded.has(item(slots, index).variant)) index++;
    if (index === slots.length) { change('complete'); return; }
    const slot = item(slots, index);
    const token = ++generation;
    const current = () => token === generation;
    let started = 0;
    let step = -1;
    function fail(reason: string) {
      if (current()) end('failed', reason);
    }
    function elapsed(at: number) {
      if (!current()) return false;
      check();
      if (!current()) return false;
      if (!Number.isSafeInteger(at - started) || at < started) {
        end('invalid', 'Недостоверное показание часов');
        return false;
      }
      if (at - started > TIMEOUT_US) {
        fail(TIMEOUT);
        return false;
      }
      return true;
    }
    function watchdog() {
      const at = now();
      if (elapsed(at)) cancelTimer = clock.timer(watchdog, Math.max(1, (TIMEOUT_US - (at - started))/1000));
    }
    function draw() {
      started = now();
      try {
        if (step === -1) {
          const fresh = hooks.open(slot, fail);
          if (!current()) { fresh.dispose(); return; }
          pass = fresh;
        }
        if (!pass) throw new Error('Не создан холст');
        pass.draw(step);
      } catch (error) {
        if (current()) end('invalid', error instanceof Error ? error.message : 'Сбой общего сценария');
        return;
      }
      if (!current()) return;
      cancelFrame = clock.frame(after);
      cancelTimer = clock.timer(watchdog, Math.max(1, (TIMEOUT_US - (now() - started))/1000));
    }
    function after() {
      const at = now();
      if (!elapsed(at)) return;
      cancelTimer?.();
      times.push(at - started);
      if (++step === 250) end('ok');
      else draw();
    }
    hooks.before(slot);
    if (!current()) return;
    // Ожидание кадра с номером попытки тоже ограничено. Часы первого
    // показа в draw() стартуют заново, непосредственно перед созданием холста.
    started = now();
    cancelFrame = clock.frame(() => {
      if (!elapsed(now())) return;
      cancelTimer?.();
      draw();
    });
    cancelTimer = clock.timer(watchdog, TIMEOUT_US/1000);
  }

  next();
  return {
    attempts, check,
    stop() {
      if (state === 'interrupted') change('cancelled');
      else end('cancelled');
    },
    resume() {
      if (state !== 'interrupted' || hooks.environment() !== 'ok') return;
      change('running');
      next();
    },
    invalidate(reason) { end('invalid', reason); },
  };
}
