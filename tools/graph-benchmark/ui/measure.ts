import { item } from './item.ts';
import type { Volume } from './scene.ts';

export type Variant = 'A' | 'B';

export interface Attempt {
  volume: Volume;
  pair: number; // 0 у прогрева, 1..5 у зачётных попыток, 6 у сверки
  order: 1 | 2;
  variant: Variant;
  phase: 'warmup' | 'timed' | 'audit';
  status: 'ok' | 'failed' | 'interrupted' | 'cancelled' | 'reset' | 'invalid';
  reason?: string;
  /** Целые микросекунды, первым идёт показ полного графа. */
  times: number[];
}

export interface Metrics {
  first: number;
  motion: number;
  filters: number;
  pause: number;
}

interface Result {
  status: 'passed' | 'slow' | 'failed' | 'incomplete' | 'invalid' | 'reference';
  runs: (Metrics & { movements: number[] })[];
  medians: Metrics | null;
}

export interface Summary {
  attempts: readonly Attempt[];
  A: Result;
  B: Result;
  winner: Variant | null;
}

export function percentile95(times: readonly number[]): number {
  return item([...times].sort((a,b) => a - b), Math.ceil(times.length * 0.95) - 1);
}

function metrics(times: readonly number[]) {
  const movements = [1,61,121,181].map((i) => percentile95(times.slice(i, i+60)));
  return {first:item(times, 0), motion:Math.max(...movements), filters:Math.max(...times.slice(241)),
    pause:Math.max(...times.slice(1)), movements};
}

function summarizeOne(attempts: readonly Attempt[], variant: Variant): Result {
  const rows = attempts.filter((a) => a.variant === variant);
  const completed = rows.filter((a) => a.status === 'ok');
  const result: Result = {runs: [], medians:null, status:'incomplete'};
  const pairs = new Set<number>();
  for (const a of completed) {
    const isTimed = a.phase === 'timed';
    const validPair = isTimed ? Number.isInteger(a.pair) && a.pair >= 1 && a.pair <= 5
      : a.pair === (a.phase === 'warmup' ? 0 : 6);
    const first = a.pair === 2 || a.pair === 4 ? 'B' : 'A';
    if (a.times.length !== 251 || Array.from(a.times).some((v) => !Number.isSafeInteger(v) || v < 0) ||
      !validPair || pairs.has(a.pair) || a.order !== (variant === first ? 1 : 2)) {
      return {...result, status:'invalid'};
    }
    pairs.add(a.pair);
    if (isTimed) result.runs.push(metrics(a.times));
  }
  const failed = rows.some((a) => a.status === 'failed' || a.times.some((v) => v > 5000000 && a.status === 'ok'));
  if (result.runs.length === 5) {
    const middle = (key:keyof Metrics) => item(result.runs.map((r) => r[key]).sort((a,b) => a-b), 2);
    const medians = { first:middle('first'), motion:middle('motion'), filters:middle('filters'), pause:middle('pause') };
    result.medians = medians;
    const pass = medians.first <= 1000000 && medians.motion <= 34000 &&
      medians.filters <= 100000 && result.runs.every((r) => r.pause <= 250000);
    result.status = item(completed, 0).volume === 50000 ? 'reference' : pass ? 'passed' : 'slow';
  }
  if (!pairs.has(0) || !pairs.has(6)) result.status = 'incomplete';
  if (failed) result.status = 'failed';
  return result;
}

/** Только предварительная рекомендация. Проверку изображения и адаптера выполняет владелец. */
export function summarize(attempts: readonly Attempt[]): Summary {
  const A = summarizeOne(attempts,'A'), B = summarizeOne(attempts,'B');
  const result: Summary = { attempts, A, B, winner:null };
  if (attempts.some((a) => a.volume !== 10000 ||
    a.status === 'cancelled' || a.status === 'invalid' || a.status === 'reset') ||
    attempts.at(-1)?.status === 'interrupted' ||
    [A,B].some((v) => v.status === 'incomplete' || v.status === 'invalid')) return result;
  if (A.status === 'passed' && B.status === 'passed') {
    if (!A.medians || !B.medians) return result;
    const left = A.medians.motion, right = B.medians.motion;
    result.winner = right < left && right * 10 <= left * 9 ? 'B' : 'A';
  } else if (A.status === 'passed') result.winner = 'A';
  else if (B.status === 'passed') result.winner = 'B';
  return result;
}
