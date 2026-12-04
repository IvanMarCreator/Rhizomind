import { EditorView } from '@codemirror/view';

export interface ParagraphLocations {
  total: number;
  documentLines: number;
  anchors: [string, number][];
}

/** Номера уникальных исходных абзацев нужны для навигации: одно и то же
 * положение прокрутки после переноса текста соответствует разным строкам. */
export function middleParagraphs(text: string): ParagraphLocations {
  const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
  const positions = new Map<string, number>();
  lines.forEach((line, index) => {
    if (/^\p{L}/u.test(line) && line.length > 10 && !/[[\]()<>`#*_|]|http/.test(line)) {
      positions.set(line, positions.has(line) ? -1 : index + 1);
    }
  });
  return {
    total: lines.length,
    documentLines: lines.length + Number(text.endsWith('\n')),
    anchors: [...positions].filter(([, n]) => n > 0),
  };
}

/** Выполняется только в интерфейсе WebDriver-сборки. Выбор курсора по
 * исходному номеру не зависит от высоты невидимых строк CodeMirror. */
export function selectMiddleParagraph({ total, documentLines, anchors }: ParagraphLocations): string {
  const content = document.querySelector<HTMLElement>('.cm-content[contenteditable="true"]');
  const view = content && EditorView.findFromDOM(content);
  if (!view) throw new Error('Нет открытого редактора для выбора середины заметки');
  const doc = view.state.doc;
  if (doc.lines !== documentLines) throw new Error(`В открытом редакторе ${doc.lines} строк, ожидалось ${documentLines}`);
  const middle = total / 2;
  const candidates = anchors.filter(([, n]) => Math.abs(n - middle) <= total * 0.05)
    .sort((a, b) => Math.abs(a[1] - middle) - Math.abs(b[1] - middle));
  for (const [text, number] of candidates) {
    const line = doc.line(number);
    // Уже изменённый в прошлом повторе абзац пропускаем.
    if (line.text !== text) continue;
    view.focus();
    view.dispatch({ selection: { anchor: line.to }, scrollIntoView: true });
    return text;
  }
  throw new Error(`Нет неизменённого исходного абзаца в середине ${total} строк`);
}

/** Каретка после End стоит в конце именно выбранного абзаца. */
export function atParagraphEnd(text: string): boolean {
  const selection = document.getSelection();
  const node = selection?.focusNode;
  if (!selection?.isCollapsed || !node) return false;
  const element = node instanceof Element ? node : node.parentElement;
  const line = element?.closest('.cm-line:not(.cm-rz-codeblock)');
  if (!line || line.textContent !== text || !line.closest('.cm-content[contenteditable="true"]') ||
      line.querySelector('a, button, [class*="link"], [contenteditable="false"]')) return false;
  const tail = document.createRange();
  tail.selectNodeContents(line);
  tail.setStart(node, selection.focusOffset);
  return tail.toString().length === 0;
}
