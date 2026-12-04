export interface ParagraphLocations {
  total: number;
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
  return { total: lines.length, anchors: [...positions].filter(([, n]) => n > 0) };
}

/** Выполняется внутри окна WebDriver. Выбирает текст из центральных 10 %
 * исходного документа; виртуализированный редактор рендерит строки частями. */
export async function selectMiddleParagraph({ total, anchors }: ParagraphLocations): Promise<string> {
  const content = document.querySelector<HTMLElement>('.cm-content[contenteditable="true"]');
  let scroller = content;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) {
    scroller = scroller.parentElement;
  }
  if (!content || !scroller) throw new Error('нет прокручиваемого предка у текста заметки');
  const known = new Map(anchors);
  const middle = total / 2;
  scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) / 2;
  let sampled: number | undefined;
  for (let pass = 0; pass < 32; pass++) {
    for (let frame = 0; frame < 4; frame++) await new Promise<void>((done) => requestAnimationFrame(() => done()));
    const box = scroller.getBoundingClientRect();
    const centre = (Math.max(box.top, 0) + Math.min(box.bottom, window.innerHeight)) / 2;
    const located = [...content.querySelectorAll<HTMLElement>(':scope > .cm-line:not(.cm-rz-codeblock)')]
      .map((row) => ({ row, text: row.textContent ?? '', y: row.getBoundingClientRect().top }))
      .filter(({ text }) => known.has(text))
      .sort((a, b) => Math.abs(a.y - centre) - Math.abs(b.y - centre));
    for (const { row, text } of located) {
      if (Math.abs((known.get(text) ?? 0) - middle) > total * 0.05 ||
          row.querySelector('a, button, [class*="link"], [contenteditable="false"]')) continue;
      // Устанавливаем только каретку, в существующем DOM. Между запросом
      // координат и отдельным щелчком переносы могли бы измениться.
      const selection = document.getSelection();
      if (!selection) throw new Error('нет выделения в редакторе');
      selection.collapse(row, row.childNodes.length);
      await new Promise<void>((done) => requestAnimationFrame(() => done()));
      return text;
    }
    sampled = known.get(located[0]?.text ?? '');
    // Высота ещё не отрисованных строк у CodeMirror оценочная. Корректируем
    // переход по уже показанному исходному номеру, иначе читаем соседний экран.
    const extent = scroller.scrollHeight - scroller.clientHeight;
    const delta = sampled === undefined ? 0 : extent * (middle - sampled) / total;
    scroller.scrollTop += Math.abs(delta) > scroller.clientHeight ? delta : scroller.clientHeight / 2;
  }
  throw new Error(`Не найден обычный абзац в середине ${total} строк, последняя опознанная строка: ${sampled ?? 'нет'}`);
}

/** Каретка после End стоит в конце именно выбранного абзаца. */
export function atParagraphEnd(text: string): boolean {
  const selection = document.getSelection();
  const node = selection?.focusNode;
  if (!selection?.isCollapsed || !node) return false;
  const element = node instanceof Element ? node : node.parentElement;
  const line = element?.closest('.cm-line');
  if (!line || line.textContent !== text || !line.closest('.cm-content[contenteditable="true"]')) return false;
  const tail = document.createRange();
  tail.selectNodeContents(line);
  tail.setStart(node, selection.focusOffset);
  return tail.toString().length === 0;
}
