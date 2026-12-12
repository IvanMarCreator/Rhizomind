// Только диагностическая сборка WebDriver. Для каждого вызова записываем
// название из контракта API и два времени в часах performance.now().
import { checkedRustProfile, type RustProfile } from './rust-relink-profile.ts';

type Counts = { done: number; total: number } | { changes: number; rescan: boolean };
type Span = [kind: 'command' | 'event', name: string, start: number, end: number | null, counts?: Counts];
interface Profile { spans: Span[]; dropped: number; rust?: (RustProfile | null)[] }
let recording: Profile | null = null;

export function startProfile(): void {
  recording = { spans: [], dropped: 0 };
}

export function endProfile(): Profile | null {
  const result = recording;
  recording = null;
  return result;
}

function begin(kind: Span[0], name: string): Span | null {
  if (!recording) return null;
  if (recording.spans.length >= 4096) {
    recording.dropped++;
    return null;
  }
  const span: Span = [kind, name, performance.now(), null];
  recording.spans.push(span);
  return span;
}

export function measureCommand<T>(name: string, invoke: () => Promise<T>): Promise<T> {
  const session = recording;
  const span = begin('command', name);
  const result = invoke();
  if (span) {
    const finish = () => { span[3] = performance.now(); };
    void result.then((reply) => {
      finish();
      if (session && name === 'entry_rename' && reply && typeof reply === 'object' && 'relink_profile' in reply) {
        (session.rust ??= []).push(checkedRustProfile(reply.relink_profile));
      }
    }, finish);
  }
  return result;
}

export function measureEvent<T>(name: string, handle: () => T, counts?: () => Counts): T {
  const span = begin('event', name);
  if (span && counts) span[4] = counts();
  try { return handle(); } finally {
    if (span) span[3] = performance.now();
  }
}
