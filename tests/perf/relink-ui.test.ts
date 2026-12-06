// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { readyQuestion, renameShownInTree } from './relink-ui.ts';

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });
const move = { from: 'Папка', to: 'Приёмник/Папка' };

it('ждёт доступную кнопку именно для переноса нужной папки', async () => {
  expect(await readyQuestion(move)).toBe(false);
  document.body.innerHTML = '<div data-testid="rename-dialog"><div class="change"><span class="from">Папка</span><span class="to">Приёмник/Папка</span></div><button disabled>Обновить ссылки</button></div>';
  const button = document.querySelector('button');
  if (!button) throw new Error('нет кнопки');
  vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ width: 80, height: 24 }));
  expect(await readyQuestion(move)).toBe(false);
  button.disabled = false;
  expect(await readyQuestion({ from: 'Узел', to: 'Новое имя' })).toBe(false);
  expect(await readyQuestion(move)).toBe(true);
  const clicks = vi.spyOn(button, 'click');
  const dialog = button.closest<HTMLElement>('[data-testid="rename-dialog"]');
  if (!dialog) throw new Error('нет диалога');
  for (const [element, style] of [[button, 'visibility:hidden'], [dialog, 'visibility:hidden'],
    [dialog, 'opacity:0'], [dialog, 'display:none'], [dialog, 'content-visibility:hidden']] as const) {
    element.style.cssText = style;
    expect(await readyQuestion(move)).toBe(false);
    expect(await readyQuestion(move, true)).toBe(false);
    expect(clicks).not.toHaveBeenCalled();
    element.style.cssText = '';
  }
});

it('не начинает следующий жест, пока дерево редактирует имя или ещё показывает старую строку', () => {
  document.body.innerHTML = '<div role="tree"><div role="treeitem" aria-level="1" aria-label="Узел"></div><div role="treeitem" aria-level="1" aria-label="Новое имя"></div><input aria-label="Новое имя"></div>';
  const renamed = { from: 'Узел', to: 'Новое имя' };
  expect(renameShownInTree(renamed)).toBe(false);
  document.querySelector('[aria-label="Узел"]')?.remove();
  expect(renameShownInTree(renamed)).toBe(false);
  document.querySelector('input')?.remove();
  expect(renameShownInTree(renamed)).toBe(true);
});
