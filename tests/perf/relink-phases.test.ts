// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { watchRenameWindow } from './relink-phases.ts';
import { readyQuestion } from './relink-ui.ts';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.replaceChildren(); });

it('разделяет доставку в DOM и задержанный кадр, сохраняя полное время обычного замера', async () => {
  document.body.innerHTML = '<section class="notifications"><div class="notice" data-tone="success">Ссылки обновлены в 100 заметках</div></section>' +
    '<div data-testid="rename-dialog"><h2>На узел ссылаются 100 заметок</h2><div class="change"><i class="from">A</i><i class="to">B</i></div><button>Обновить ссылки</button></div>';
  const button = document.querySelector('button');
  const section = document.querySelector('section');
  if (!button || !section) throw new Error('Не создалась тестовая разметка');
  vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ width: 80, height: 20 }));
  let now = 10;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const next: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => next.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal('PerformanceObserver', { supportedEntryTypes: [] });
  vi.stubGlobal('__rzRelinkProfile', { start: () => undefined });
  watchRenameWindow();
  now = 25;
  const elapsed = readyQuestion({ from: 'A', to: 'B' }, false);
  now = 85;
  section.insertAdjacentHTML('beforeend', '<div class="notice" data-tone="success">Ссылки обновлены в 100 заметках</div>');
  await Promise.resolve(); // MutationObserver, до следующего кадра.
  now = 505;
  for (const frame of next.splice(0)) frame(now);
  expect(await elapsed).toBe(480);
  expect(window.__rzRelinkWindow?.finish()).toMatchObject({ click: 25, successDom: 85, frame: 505 });
  expect(window.__rzRelinkWindow).toBeUndefined();
});
