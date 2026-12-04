// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { activeBacklink } from './probe.ts';

const target = 'Длинная заметка 5000 строк';
const source = 'Узел';

function panel(body: string, title = target) {
  document.body.innerHTML = `<nav aria-label="Путь к заметке"></nav>
    <aside class="right-panel"><button role="tab" aria-selected="true" aria-label="Обратные ссылки"></button>
      <div class="backlinks">${body}</div></aside>`;
  const nav = document.querySelector('nav');
  if (nav) nav.textContent = title;
}

const empty = '<p class="state-text">Нет обратных ссылок</p>';
const group = `<ul class="groups"><li class="group"><button class="note" aria-label="Открыть «Узел»"></button>
  <button class="line"><mark class="link">[[Длинная заметка 5000 строк]]</mark></button></li></ul>`;

afterEach(() => document.body.replaceChildren());

describe('наблюдение обратной ссылки во время набора', () => {
  it('не принимает отсутствие кнопки при загрузке, ошибке или смене заметки за исчезновение ссылки', () => {
    for (const body of ['', '<p class="state-text">Индекс строится… 8 %</p>', '<p role="alert">Ошибка чтения</p>']) {
      panel(body);
      expect(activeBacklink(target, source)).toBe('pending');
    }
    panel(empty, source);
    expect(activeBacklink(target, source)).toBe('pending');
    panel(empty);
    expect(activeBacklink(target, source)).toBe('absent');
  });

  it('подтверждает конкретную строку нужного источника при добавлении', () => {
    panel(group);
    expect(activeBacklink(target, source)).toBe('present');
    panel(group.replace(`[[${target}]]`, '[[Подмена]]'));
    expect(activeBacklink(target, source)).toBe('pending');
  });
});
