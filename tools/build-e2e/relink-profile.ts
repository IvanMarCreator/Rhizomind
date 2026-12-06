// Только диагностическая сборка WebDriver. Для каждого вызова записываем
// название из контракта API и два времени в часах performance.now().
type Counts = { done: number; total: number } | { changes: number; rescan: boolean };
type Span = [kind: 'command' | 'event', name: string, start: number, end: number | null, counts?: Counts];
interface Profile { spans: Span[]; dropped: number }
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
  const span = begin('command', name);
  const result = invoke();
  if (span) {
    const finish = () => { span[3] = performance.now(); };
    void result.then(finish, finish);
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
