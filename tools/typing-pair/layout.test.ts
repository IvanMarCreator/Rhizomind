// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { editorLayout } from './layout.ts';

afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

it.each([[0, 0], [15, 0], [0, 15], [15, 15]])('выравнивает текст при внешней и внутренней полосах %i/%i px', async (outer, inner) => {
  document.body.innerHTML = '<div id="scroll" style="overflow-y:auto"><article class="column" style="padding-inline:32px"><div class="cm-editor"><div class="cm-content"></div></div></article></div>';
  const column = document.querySelector<HTMLElement>('.column');
  const editor = document.querySelector<HTMLElement>('.cm-editor');
  const content = document.querySelector<HTMLElement>('.cm-content');
  const scroll = document.querySelector<HTMLElement>('#scroll');
  if (!column || !editor || !content || !scroll) throw new Error('Нет редактора');
  Object.defineProperties(scroll, { scrollHeight: { value: 5000 }, clientHeight: { value: 500 }, clientWidth: { value: 424 - outer } });
  const editorWidth = () => Math.min(parseFloat(editor.style.maxWidth) || 1000, 424 - outer - 2 * parseFloat(column.style.paddingInline));
  vi.spyOn(content, 'getBoundingClientRect').mockImplementation(() => DOMRect.fromRect({ width: editorWidth() - inner }));
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => queueMicrotask(() => cb(0)));
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  editor.style.maxWidth = '360px';
  expect(content.getBoundingClientRect().width).toBe(360 - outer - inner);
  const options = { width: 360, calibrate: true, sampleFrames: false };
  const result = await editorLayout(options);
  expect(result.geometry.width).toBe(360);
  expect(result.trials[0]?.contentWidth).toBe(360 - outer - inner);
  expect((await editorLayout({ ...options, calibrate: false })).geometry).toEqual(result.geometry);
});
