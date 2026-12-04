interface LayoutOptions {
  width: number;
  calibrate: boolean;
  sampleFrames: boolean;
}

/** Самодостаточная функция для WebDriver. Меняет только горизонтальный размер
 * колонки до таймера. Чтение после последней клавиши ничего не меняет. */
export async function editorLayout({ width, calibrate, sampleFrames }: LayoutOptions) {
  const editor = document.querySelector<HTMLElement>('.cm-editor');
  const column = editor?.closest<HTMLElement>('article.column');
  const content = editor?.querySelector<HTMLElement>('.cm-content');
  if (!editor || !column || !content) throw new Error('Нет колонки открытой заметки');
  let scroller = content.parentElement;
  while (scroller && !(/auto|scroll/.test(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight)) scroller = scroller.parentElement;
  if (!scroller) throw new Error('Нет области прокрутки');
  const area = scroller;
  const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
  const settle = async () => { await frame(); await frame(); await frame(); };
  const read = () => ({
    contentWidth: content.getBoundingClientRect().width, editorWidth: editor.getBoundingClientRect().width,
    columnWidth: column.getBoundingClientRect().width, paddingInline: getComputedStyle(column).paddingInline,
    editorMaxWidth: getComputedStyle(editor).maxWidth, scrollWidth: area.clientWidth,
    scrollGutterAndBorder: area.offsetWidth - area.clientWidth,
  });
  await document.fonts.ready;
  const trials = [read()];
  if (calibrate) {
    // Открытая панель и полоса прокрутки могут забрать часть доступных 360 px.
    // Освобождаем одинаковые боковые поля у всех трёх условий. Если полоса
    // внутри самого редактора, компенсируем её по реально измеренному тексту.
    column.style.paddingInline = '0px';
    // Перед следующим участком сохраняем уже подобранную величину: лишнее
    // изменение ширины заставило бы CodeMirror повторно переносить строки.
    let cap = Number.parseFloat(editor.style.maxWidth) || width;
    for (let i = 0; i < 4; i++) {
      editor.style.maxWidth = cap + 'px';
      await settle();
      const actual = read();
      trials.push(actual);
      if (actual.contentWidth === width) break;
      cap += width - actual.contentWidth;
    }
  } else await settle();
  const style = getComputedStyle(content);
  const frames: number[] = [];
  if (sampleFrames) for (let i = 0; i < 10; i++) frames.push(await frame());
  const mode = document.querySelector('[role="radiogroup"] [role="radio"][aria-checked="true"]')?.getAttribute('aria-label');
  return { trials, geometry: { width: content.getBoundingClientRect().width, viewportHeight: area.clientHeight, mode,
    windowWidth: innerWidth, windowHeight: innerHeight, dpr: devicePixelRatio, font: style.fontFamily,
    fontSize: style.fontSize, lineHeight: style.lineHeight }, userAgent: navigator.userAgent,
    frameMs: frames.slice(1).map((time, i) => time - (frames[i] ?? time)) };
}
