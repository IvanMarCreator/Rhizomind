// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { atParagraphEnd, middleParagraphs, selectMiddleParagraph } from './middle-caret.ts';

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('позиция набора в середине длинной заметки', () => {
  it('сохраняет исходные номера уникальных обычных абзацев для навигации', () => {
    const lines = Array<string>(100).fill('');
    lines[5] = lines[47] = 'Повторяющаяся строка';
    lines[49] = 'Важный абзац в середине.';
    lines[50] = 'Переход [[Другой файл]]';
    lines[51] = '2. Продолжение списка';
    lines[70] = 'Обычный текст за пределами середины.';
    expect(middleParagraphs(lines.join('\n') + '\n')).toEqual({
      total: 100,
      anchors: [['Важный абзац в середине.', 50], ['Обычный текст за пределами середины.', 71]],
    });
  });

  it('пропускает экран с виджетом и уточняет прокрутку по номеру сместившейся строки', async () => {
    document.body.innerHTML = '<section style="overflow-y: auto"><div class="cm-content" contenteditable="true"><div class="cm-line"></div></div></section>';
    const scroller = document.querySelector('section');
    const row = document.querySelector('.cm-line');
    if (!scroller || !row) throw new Error('нет редактора');
    vi.stubGlobal('requestAnimationFrame', (done: FrameRequestCallback) => queueMicrotask(() => done(0)));
    const moves: number[] = [];
    Object.defineProperties(scroller, {
      clientHeight: { value: 100 },
      scrollHeight: { get: () => moves.length ? 3000 : 2000 },
      scrollTop: {
        get: () => moves.at(-1) ?? 0,
        set: (at: number) => {
          moves.push(at);
          if (moves.length === 1) row.innerHTML = '<button>Открыть вложение</button>';
          else row.textContent = at < 1500 ? 'Строка до середины' : 'Абзац в центре';
        },
      },
    });
    const target = await selectMiddleParagraph({
      total: 100, anchors: [['Открыть вложение', 50], ['Строка до середины', 15], ['Абзац в центре', 51]],
    });
    expect(moves).toEqual([950, 1000, 2015]);
    expect(target).toBe('Абзац в центре');
    expect(atParagraphEnd(target)).toBe(true);
  });

  it('проверяет конец выбранного абзаца по настоящему выделению редактора', () => {
    document.body.innerHTML = '<div class="cm-content" contenteditable="true"><div class="cm-line">Слова длинного абзаца.</div></div>';
    const node = document.querySelector('.cm-line')?.firstChild;
    const selection = document.getSelection();
    if (!node || !selection) throw new Error('нет строки редактора');
    const text = node.textContent ?? '';
    selection.collapse(node, 5);
    expect(atParagraphEnd(text)).toBe(false);
    selection.collapse(node, text.length);
    expect(atParagraphEnd(text)).toBe(true);
    expect(atParagraphEnd('Соседний абзац.')).toBe(false);
  });
});
