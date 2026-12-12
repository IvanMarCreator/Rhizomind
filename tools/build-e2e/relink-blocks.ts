import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkedRustProfile } from './rust-relink-profile.ts';

// 2000 мс — прежний предел. 5000 мс отдельно отмечает масштаб тех двух
// наблюдений (5585 и 7230 мс), ради которых добавлен внутренний профиль.
export function evidence(elapsed: number[], allBlocksComplete = true) {
  const atMost2s = elapsed.filter((value) => value <= 2000).length;
  const over2s = elapsed.length - atMost2s;
  const atLeast5s = elapsed.filter((value) => value >= 5000).length;
  const complete = elapsed.length === 9 && allBlocksComplete;
  return { valid: elapsed.length, complete, atMost2s, over2s, atLeast5s, comparable: complete && atMost2s > 0 && over2s > 0 };
}

function read<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; }
  catch { return null; } // Прерванный файл оставляем в артефакте, его блок будет неполным.
}
type WindowSample = {
  block: number; run: number; canonicalMs: number;
  windowPhases: { click: number; successDom: number | null; frame: number };
  transport: { dropped: number; rust?: unknown[]; spans: [string, string, number, number | null][] };
};
type WindowReport = { complete: boolean; completedRuns: number; summaries: { id: string; limitMs: number; median: number; pass: boolean; perRepeat: number[] }[] };

export function summarizeBlocks(root: string, outcomes: string[]) {
  const blocks = [];
  for (const block of [1, 2, 3]) {
    const dir = path.join(root, `block-${block}`, 'perf');
    const report = read<WindowReport>(path.join(dir, 'links-win32-10000.json'));
    const rename = report?.summaries?.find((summary) => summary.id === 'rename');
    const runs = [];
    for (const run of [1, 2, 3]) {
      const source = read<WindowSample>(path.join(dir, `rename-phases-${run}.json`));
      const rust = checkedRustProfile(source?.transport?.rust?.[0]);
      if (!source?.windowPhases || source.block !== block || source.run !== run || !rust || source.transport.dropped !== 0 ||
          source.transport.rust?.length !== 1 || rust.sample !== (block - 1) * 3 + run ||
          !Array.isArray(source.transport.spans)) continue;
      const { click, frame, successDom } = source.windowPhases;
      if (!Number.isFinite(click) || click <= 0 || !Number.isFinite(frame) ||
          typeof successDom !== 'number' || !Number.isFinite(successDom) || successDom < click || successDom > frame ||
          !Number.isFinite(source.canonicalMs) || Math.abs(frame - click - source.canonicalMs) > 0.000_001) continue;
      const updated = source.transport.spans.find(([kind, name, start]) => kind === 'event' && name === 'links:updated' &&
        start >= click && start <= successDom);
      const renamed = source.transport.spans.find(([kind, name, start, end]) => kind === 'command' && name === 'entry_rename' &&
        start >= click && end !== null && updated !== undefined && start <= updated[2] && end >= start);
      const canonicalMs = rename?.perRepeat?.[run - 1];
      if (!renamed || !updated || !Number.isFinite(frame - click) || !(frame >= click) ||
          (report?.complete && (canonicalMs === undefined || Math.abs(frame - click - canonicalMs) > 0.000_001)) ||
          rust.phases['file.replace']?.[0] !== 100 || rust.phases['journal.start_io']?.[0] !== 100 ||
          rust.phases['journal.done_io']?.[0] !== 100) continue;
      runs.push({ run, windowMs: frame - click, commandToEventMs: updated[2] - renamed[2],
        rustToEmitMs: rust.updated_start_ms, rust });
    }
    // Медиану берём из приёмочного отчёта только для полного прогона.
    const complete = report?.complete === true && report.completedRuns === 3 && rename?.limitMs === 2000;
    blocks.push({ block, outcome: outcomes[block - 1] ?? 'unknown', complete, renameMedianMs: complete ? rename.median : null,
      renamePassed: complete ? rename.pass : null, runs });
  }
  return { blocks, evidence: evidence(blocks.flatMap((b) => b.runs.map((r) => r.windowMs)), blocks.every((b) => b.complete)) };
}

function main() {
  const root = path.join(import.meta.dirname, '../..', 'test-results');
  const result = summarizeBlocks(root, (process.env.BLOCK_OUTCOMES ?? '').split(','));
  const lines = ['## Переименование со 100 ссылками на одном Windows-раннере', '',
    '| Блок | Исход всего блока | Медиана переименования, мс | Предел 2000 мс | Полные профили |',
    '|---|---|---:|---|---:|',
    ...result.blocks.map((b) => `| ${b.block} | ${b.outcome} | ${b.renameMedianMs?.toFixed(1) ?? '—'} | ${b.renamePassed === null ? 'нет полного прогона' : b.renamePassed ? 'пройден' : 'превышен'} | ${b.runs.length}/3 |`),
    '', '| Блок / повтор | Клик → кадр, мс | Команда → событие в JS | Rust → отправка события | Очередь | Flush | План | Запись плана | Публикация |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|'];
  for (const b of result.blocks) {
    for (const r of b.runs) {
      const stages = ['command.serial', 'command.flush', 'command.plan', 'command.run', 'command.publish'];
      const ms = [r.windowMs, r.commandToEventMs, r.rustToEmitMs, ...stages.map((s) => r.rust.phases[s]?.[1])];
      lines.push(`| ${b.block} / ${r.run} | ${ms.map((t) => t?.toFixed(1) ?? '—').join(' | ')} |`);
    }
  }
  const e = result.evidence;
  lines.push('', `Получено полных профилей: ${e.valid} из 9. Из них уложились в 2 с — ${e.atMost2s}, превысили — ${e.over2s}, из них не короче 5 с — ${e.atLeast5s}.`,
    e.comparable ? 'На одной машине есть быстрые и медленные повторы с сопоставимыми фазами.' : 'Полного парного сравнения быстрых и медленных фаз на этой машине нет.',
    e.atLeast5s ? 'Получено наблюдение масштаба ранее зарегистрированных 5,6–7,2 с.' :
      e.valid ? `Среди ${e.valid} проверенных профилей не обнаружено задержки от 5 с.` : 'Для проверки задержки от 5 с нет пригодных профилей.',
    'Вложенные этапы входят в родительские. Суммы по файлам и ожиданиям замка включают параллельных исполнителей. JSON хранит количество, сумму и максимум каждого этапа. Наблюдаемая задержка этапа сама по себе не устанавливает причину на уровне Windows или накопителя.');
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, 'joined.json'), JSON.stringify(result, null, 2));
  writeFileSync(path.join(root, 'joined.md'), lines.join('\n') + '\n');
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  if (!e.complete || result.blocks.some((b) => !b.complete)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
