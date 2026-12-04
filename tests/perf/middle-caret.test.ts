// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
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
      total: 100, documentLines: 101,
      anchors: [['Важный абзац в середине.', 50], ['Обычный текст за пределами середины.', 71]],
    });
  });

  it('выбирает точную исходную строку вне видимой области, даже после набора в предыдущем абзаце', async () => {
    const lines = Array<string>(5000).fill('Повторяющийся абзац.');
    lines[2499] = 'Первый обычный абзац.';
    lines[2500] = 'Следующий обычный абзац.';
    const original = lines.join('\n') + '\n';
    const places = middleParagraphs(original);
    const view = new EditorView({ parent: document.body, doc: original });
    try {
      expect(view.contentDOM.textContent).not.toContain(lines[2499]);
      // С9.5 до выбора середины печатает в конце, после последнего перевода строки.
      view.dispatch({ changes: { from: view.state.doc.length, insert: 'конец' } });
      expect(await selectMiddleParagraph(places)).toBe(lines[2499]);
      expect(view.state.selection.main.head).toBe(view.state.doc.line(2500).to);
      expect(view.state.doc.toString()).toBe(original + 'конец');
      view.dispatch(view.state.replaceSelection('уже набрано'));
      const edited = view.state.doc.toString();
      expect(await selectMiddleParagraph(places)).toBe(lines[2500]);
      expect(view.state.selection.main.head).toBe(view.state.doc.line(2501).to);
      expect(view.state.doc.toString()).toBe(edited);
    } finally {
      view.destroy();
    }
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
