// Имена согласованы с Rust-сборкой WebDriver. Произвольные ключи и строки
// ответа команды не могут попасть в диагностический артефакт.
export const phaseNames = [
  'command.serial', 'command.flush', 'command.plan', 'command.rename', 'command.apply_rename', 'command.run', 'command.publish',
  'publish.apply_own', 'publish.events', 'publish.updated_emit',
  'own.writer_lock', 'own.list', 'own.index', 'index.read_document', 'index.write_lock', 'index.upsert',
  'file.read', 'file.rewrite', 'file.temp', 'temp.sync', 'file.journal', 'journal.mutex', 'journal.start_io', 'journal.done_io',
  'file.recheck', 'file.replace', 'file.version_after',
] as const;
type Times = [calls: number, sumMs: number, maxMs: number];
export interface RustProfile {
  sample: number; total_ms: number; updated_start_ms: number; updated_end_ms: number;
  phases: Record<string, Times>;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function time(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function checkedRustProfile(value: unknown): RustProfile | null {
  if (!object(value) || Object.keys(value).length !== 5) return null;
  const { sample, total_ms, updated_start_ms, updated_end_ms, phases } = value;
  if (!time(sample) || !Number.isInteger(sample) || sample < 1 || sample > 9 || !time(total_ms) ||
      !time(updated_start_ms) || !time(updated_end_ms) || updated_start_ms > updated_end_ms || updated_end_ms > total_ms ||
      !object(phases) || Object.keys(phases).length !== phaseNames.length) return null;
  const checked: Record<string, Times> = {};
  for (const name of phaseNames) {
    const row = phases[name];
    if (!Array.isArray(row) || row.length !== 3) return null;
    const [calls, sum, max]: unknown[] = row;
    if (!time(calls) || !Number.isSafeInteger(calls) || calls < 1 || !time(sum) || !time(max) || max > sum) return null;
    checked[name] = [calls, sum, max];
  }
  return { sample, total_ms, updated_start_ms, updated_end_ms, phases: checked };
}
