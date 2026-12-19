// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, within } from '@testing-library/dom';
import { mount } from './ui/main.ts';
import { browserClock } from './ui/series.ts';
import { FONT, type Frame, type Audit } from './ui/frame.ts';
import { initialView, makeFrame } from './ui/frame.ts';
import { controlScene } from './ui/scene.ts';
import { applyAction } from './ui/scenario.ts';
import { item } from './ui/item.ts';

const devices = vi.hoisted(() => ({
  unavailable: new Set<string>(), omit: false, attempts: [] as string[], font: '', loss: () => {},
  submit: (_variant: string, _frame: Frame) => {},
}));

// В jsdom нет графического устройства. Модель, управление, таймеры, проверка
// отправленных примитивов и общий слой подписей остаются настоящими.
function factory(variant: string) {
  return (_canvas: HTMLCanvasElement, fail: (reason:string) => void) => {
    devices.attempts.push(variant);
    if (devices.unavailable.has(variant)) fail(variant === 'B' ? 'WebGL 2 недоступен' : 'Нет Canvas');
    devices.loss = () => fail('Потерян контекст ' + variant);
    return {
      dispose() {},
      draw(frame: Frame, audit?: Audit) {
        devices.submit(variant, frame);
        if (!audit) return;
        for (const id of frame.nodes) audit.node(id);
        for (let i = devices.omit ? 2 : 0; i < frame.edges.length; i += 2) {
          audit.edge(item(frame.edges,i), item(frame.edges,i+1));
        }
      },
    };
  };
}
vi.mock('./ui/canvas.ts', async (original) => ({
  ...await original<typeof import('./ui/canvas.ts')>(), createCanvasRenderer: factory('A'),
}));
vi.mock('./ui/webgl.ts', () => ({createWebGLRenderer: factory('B')}));

const queue = new Set<() => void>();
const timers = new Set<() => void>();
const root = document.createElement('main');
const get = within(root);
let dispose = () => {};
let now = 0;

function el<T extends HTMLElement = HTMLElement>(selector:string) {
  const result = root.querySelector<T>(selector);
  if (!result) throw new Error('Нет элемента ' + selector);
  return result;
}
const button = (id:string) => el<HTMLButtonElement>('#' + id);
function tick() {
  now += 16;
  const fn = item([...queue], 0);
  queue.delete(fn);
  fn();
}
function until(predicate: () => boolean) {
  for (let i = 0; !predicate() && i < 3800; i++) tick();
  expect(predicate()).toBe(true);
}
beforeEach(() => {
  devices.unavailable.clear();
  devices.attempts = [];
  devices.omit = false;
  devices.font = '';
  queue.clear();
  timers.clear();
  now = 0;
  document.body.append(root);
  vi.spyOn(browserClock,'now').mockImplementation(() => now);
  vi.spyOn(browserClock,'frame').mockImplementation((cb) => {
    queue.add(cb);
    return () => { queue.delete(cb); };
  });
  vi.spyOn(browserClock,'timer').mockImplementation((cb) => {
    timers.add(cb);
    return () => { timers.delete(cb); };
  });
  vi.spyOn(document,'hasFocus').mockReturnValue(true);
  vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,800,500));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const ctx = {
      canvas:this, font:'', clearRect() {}, setTransform() {}, fillRect() {}, fillText() {},
      measureText(text:string) { devices.font = ctx.font; return {width:text.length*7}; },
    };
    return ctx as unknown as CanvasRenderingContext2D;
  });
  dispose = mount(root);
});
afterEach(() => {
  dispose();
  root.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('manualWebGLFrame показывает последний кадр без нового ввода и без цикла отрисовки', () => {
  // Представление отстаёт на одну отправку. События управления и оба такта настоящей очереди независимы.
  const lag: { shown?: Frame; pending?: Frame } = {};
  const submit = vi.spyOn(devices,'submit').mockImplementation((variant,frame) => {
    if (variant !== 'B') return;
    if (lag.pending) lag.shown = lag.pending;
    lag.pending = frame;
  });
  const stage = el('#stage');
  expect(queue.size).toBe(0);
  button('variant-B').click();
  const hover = () => stage.dispatchEvent(Object.assign(new Event('pointermove'),{clientX:400,clientY:250,buttons:0}));
  hover();
  expect(lag.shown?.selected).toBeNull();
  expect(lag.pending?.selected).toBe(0);
  const number = stage.dataset.frame;
  for (let i = 0; i < 2 && queue.size; i++) tick();
  expect(lag.shown?.selected).toBe(0);
  expect(lag.shown).toBe(lag.pending);
  expect(stage.dataset.frame).toBe(number);
  expect(submit).toHaveBeenCalledTimes(3);
  expect(queue.size).toBe(0);

  // Пока меняется кадр, на каждом такте только одна отправка от самого ввода.
  submit.mockClear();
  for (let i = 0; i < 6; i++) {
    if (i % 2) hover();
    else fireEvent.pointerLeave(stage);
    expect(queue.size).toBe(1);
    tick();
    expect(submit).toHaveBeenCalledTimes(i+1);
  }
  fireEvent.pointerLeave(stage);
  button('theme').click();
  expect(queue.size).toBe(1);
  tick();
  tick();
  expect(submit).toHaveBeenCalledTimes(9);
  expect(lag.shown).toBe(lag.pending);
  expect(lag.shown).toMatchObject({selected:null,theme:'dark'});
  expect(queue.size).toBe(0);
});

it.each(['смена варианта','потеря контекста','начало серии','выход'])('manualWebGLFrame отмена — %s', (action) => {
  const submit = vi.spyOn(devices,'submit');
  button('variant-B').click();
  expect(queue.size).toBe(1);
  tick();
  const stale = item([...queue],0);
  if (action === 'смена варианта') button('variant-A').click();
  if (action === 'потеря контекста') devices.loss();
  if (action === 'начало серии') button('compare').click();
  if (action === 'выход') dispose();
  expect(queue.has(stale)).toBe(false);
  submit.mockClear();
  stale();
  expect(submit).not.toHaveBeenCalled();
  expect(queue.size).toBe(action === 'начало серии' ? 1 : 0);
});

it('keyboardRunAndCancel', () => {
  const compare = get.getByRole('button',{name:'Сравнить'});
  expect(devices.font).toBe(FONT);
  expect(el('#stage').dataset.nodes).toBe('4');
  expect(fireEvent.keyDown(document, {key:'Tab'})).toBe(true);
  expect(compare.tabIndex).toBe(0);
  compare.focus();
  // jsdom не исполняет стандартное действие нативной кнопки при Enter.
  if (fireEvent.keyDown(compare, {key:'Enter'})) compare.click();
  expect(root.dataset.state).toBe('running');
  expect(get.getByRole('button',{name:'Остановить'})).toBe(document.activeElement);
  expect(button('variant-B').disabled).toBe(true);
  expect(button('continue').hidden || button('continue').disabled).toBe(true);
  until(() => root.dataset.phase === 'warmup');
  tick();
  const stale = item([...queue],0);
  fireEvent.keyDown(document, {key:'Escape'});
  expect(root.dataset.state).toBe('cancelled');
  expect(queue.size).toBe(0);
  compare.click();
  stale();
  expect(root.dataset.state).toBe('running');
  button('stop').click();
  expect(root.dataset.state).toBe('cancelled');
});

it('склонение счётчиков, случайное исключение обоих вариантов обратимо', () => {
  expect(el('#counts').textContent).toBe('4 узла · 3 связи');
  button('reject-A').click();
  button('reject-B').click();
  expect(button('compare').disabled).toBe(true);
  get.getByRole('button', {name:'Вернуть А'}).click();
  expect(button('variant-A').disabled).toBe(false);
  expect(button('compare').disabled).toBe(false);
  expect(el('#stage').dataset.variant).toBe('A');
});

describe('страница в окне Tauri', () => {
  const style = document.createElement('style');
  style.textContent = readFileSync(path.join(import.meta.dirname,'ui','style.css'),'utf8');
  beforeEach(() => {
    root.id = 'app';
    document.head.append(style);
    return () => { style.remove(); root.removeAttribute('id'); };
  });

  it('полоса прокрутки и фон окна следуют за темой', () => {
    for (const theme of ['light','dark','light']) {
      if (root.dataset.theme !== theme) button('theme').click();
      const page = getComputedStyle(document.documentElement);
      expect(page.colorScheme).toBe(theme);
      // jsdom возвращает ссылку на переменную без подстановки её значения.
      const background = page.backgroundColor === 'var(--page)' ? page.getPropertyValue('--page') : page.backgroundColor;
      const colors = theme === 'light' ? ['#eff2f5','rgb(239, 242, 245)'] : ['#0e1420','rgb(14, 20, 32)'];
      expect(colors).toContain(background.trim());
    }
  });

  it('изолированный фрейм не занимает место в окне', () => {
    const frame = document.createElement('iframe');
    frame.id = '__tauri_isolation__';
    document.body.append(frame);
    try {
      const look = getComputedStyle(frame);
      expect(look.position).toBe('absolute');
      expect(look.width).toBe('0px');
      expect(look.height).toBe('0px');
      expect(look.visibility).toBe('hidden');
    } finally {
      frame.remove();
    }
  });
});

it('ручное исключение после замера не добавляет вторую сверку и отменяется', () => {
  button('compare').click();
  until(() => root.dataset.state === 'complete');
  const report = el('#report-10000');
  const initial = report.textContent;
  expect(initial).toContain('Рекомендация · А');
  button('reject-B').click();
  expect(report.querySelectorAll('[data-phase="audit"][data-variant="B"]')).toHaveLength(1);
  const manual = el<HTMLTableRowElement>('#report-10000 [data-phase="manual"][data-variant="B"]');
  expect(manual.textContent).toContain('Ручная проверка');
  expect(manual.textContent).not.toContain('/251');
  expect(manual.cells[1]?.textContent).toBe('—');
  expect(report.querySelector('tfoot')?.textContent).toContain('Исключён');
  expect(report.textContent).toContain('Рекомендация · А');
  button('reject-B').click();
  expect(report.textContent).toBe(initial);
}, 60000);

it('ручное управление, смена темы и запрет внешнего сброса', () => {
  const stage = el('#stage');
  fireEvent.pointerMove(stage, {clientX:400, clientY:250});
  expect(stage.dataset.selected).toBe('0');
  fireEvent.pointerDown(stage, {clientX:400, clientY:250,button:0,pointerId:1});
  fireEvent.pointerMove(stage, {clientX:460,clientY:250,pointerId:1,buttons:1});
  fireEvent.pointerUp(stage, {clientX:460,clientY:250,pointerId:1});
  fireEvent.pointerMove(stage, {clientX:400,clientY:250});
  expect(stage.dataset.selected).toBe('');
  fireEvent.wheel(stage, {deltaY:-120,clientX:400,clientY:250});
  expect(Number(stage.dataset.zoom)).toBeGreaterThan(1);
  button('reset-view').click();
  expect(stage.dataset.zoom).toBe('1');
  const previous = root.dataset.theme;
  button('theme').click();
  expect(root.dataset.theme).not.toBe(previous);
  expect(fireEvent.drop(stage, {dataTransfer:{types:['Files']}})).toBe(false);
});

it.each(['lostpointercapture', 'pointerleave'])('после %s указатель без зажатой кнопки не двигает узел', (event) => {
  const stage = el('#stage');
  fireEvent.pointerDown(stage, {clientX:400, clientY:250, button:0, pointerId:1});
  fireEvent.pointerMove(stage, {clientX:460,clientY:250,pointerId:1,buttons:1});
  stage.dispatchEvent(new Event(event));
  fireEvent.pointerMove(stage, {clientX:560,clientY:250,pointerId:1,buttons:0});
  expect(stage.dataset.selected).toBe('');
  fireEvent.pointerMove(stage, {clientX:460,clientY:250,pointerId:1,buttons:0});
  expect(stage.dataset.selected).toBe('0');
});

it('подпись Note 42 на внешней стороне связи до и после перетаскивания', () => {
  const scene = controlScene();
  const view = initialView(800,500);
  const frame = makeFrame(scene,view,() => 55);
  const lower = frame.labels.find((l) => l.text === 'Note 42');
  expect(lower?.y).toBeGreaterThan(item(frame.y,3)+item(frame.radius,3));
  const down = applyAction(scene,view,{type:'down',x:item(frame.x,3),y:item(frame.y,3)});
  const moved = applyAction(scene,down,{type:'up',x:400,y:110});
  const next = makeFrame(scene,moved,() => 55);
  const upper = next.labels.find((l) => l.text === 'Note 42');
  expect(upper && upper.y + upper.height).toBeLessThan(item(next.y,3)-item(next.radius,3));
});

it('после отсечки А не запускается повторно в ручном режиме', () => {
  devices.unavailable.add('B');
  button('compare').click();
  until(() => root.dataset.phase === 'warmup');
  now += 5001;
  item([...timers],0)();
  until(() => root.dataset.state === 'complete');
  expect(button('variant-A').disabled).toBe(true);
  expect(el('#report-10000').textContent).toContain('Нет следующего кадра');
});

it('потеря общего слоя между кадрами отменяет сравнение', () => {
  button('compare').click();
  until(() => root.dataset.phase === 'warmup');
  tick();
  el('canvas.labels').dispatchEvent(new Event('contextlost'));
  expect(root.dataset.state).toBe('invalid');
  expect(el('#report-10000').textContent).toContain('подписей');
  expect(queue.size+timers.size).toBe(0);
});

it('unavailableB', () => {
  devices.unavailable.add('B');
  button('compare').click();
  until(() => root.dataset.state === 'complete');
  const report = el('#report-10000');
  expect(report.textContent).toContain('WebGL 2 недоступен');
  expect(report.querySelectorAll('[data-variant="A"][data-phase="timed"][data-result="ok"]')).toHaveLength(5);
  expect(report.querySelectorAll('[data-variant="B"][data-phase="timed"]')).toHaveLength(0);
  expect(button('variant-B').disabled).toBe(true);
  expect(el('#stage').dataset.nodes).toBe('10000');
  fireEvent.pointerMove(el('#stage'),{clientX:400,clientY:250});
  expect(el('#selection').textContent).toContain('1 009 соседей');
  expect(root.textContent).toContain('Запас не проверен');
  for (const [filter,visible] of [['tag',253],['attachment',103],['search',3]] as const) {
    el('[data-filter="' + filter + '"]').click();
    expect(el('#selection').textContent).toBe('');
    fireEvent.pointerMove(el('#stage'),{clientX:400,clientY:250});
    expect.soft(el('#selection').textContent).toBe('Узел 0 · ' + visible + ' из 1 009 соседей');
  }
  expect(el('#stage').dataset.nodes).toBe('51');
  expect(el('#counts').textContent).toBe('51 узел · 147 связей');
  el('[data-filter="empty"]').click();
  expect(el('#stage').dataset.nodes).toBe('0');
  el('[data-filter="all"]').click();
  expect(el('#stage').dataset.edges).toBe('39001');
  const first = report.textContent;
  devices.unavailable.add('A');
  button('continue').click();
  expect(root.dataset.volume).toBe('50000');
  vi.stubGlobal('devicePixelRatio',1.25);
  tick();
  expect(root.dataset.state).toBe('reset');
  expect(el('#report-10000').textContent).toBe(first);
  button('compare').click();
  expect(root.dataset.volume).toBe('50000');
  until(() => root.dataset.state === 'complete');
  expect(el('#report-50000').textContent).toContain('Нет Canvas');
  expect(el('#report-10000').textContent).toBe(first);
}, 60000);

it('владелец отмечает неверную картинку только у Б. Прерывание и сброс размера различаются', () => {
  button('reject-B').click();
  expect(button('variant-B').disabled).toBe(true);
  button('compare').click();
  until(() => root.dataset.phase === 'warmup');
  expect(button('reject-B').disabled).toBe(true);
  vi.spyOn(document,'hasFocus').mockReturnValue(false);
  fireEvent.blur(window);
  expect(root.dataset.state).toBe('interrupted');
  vi.spyOn(document,'hasFocus').mockReturnValue(true);
  fireEvent.focus(window);
  expect(root.dataset.state).toBe('interrupted');
  button('resume').click();
  expect(root.dataset.state).toBe('running');
  vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,850,500));
  fireEvent.resize(window);
  expect(root.dataset.state).toBe('reset');
  expect(el('#report-10000').textContent).not.toContain('Рекомендация');
});

it('смена высоты окна сбрасывает серию даже при неизменном размере графа', () => {
  vi.stubGlobal('innerHeight',605);
  button('compare').click();
  tick();
  fireEvent.resize(window);
  expect(root.dataset.state).toBe('running');
  vi.stubGlobal('innerHeight',555);
  fireEvent.resize(window);
  expect(root.dataset.state).toBe('reset');
  expect(queue.size + timers.size).toBe(0);
  expect(el('#report-10000').textContent).not.toContain('Рекомендация');
});

it('смена высоты окна до опоздавшего resize имеет приоритет над отсечкой кадра', () => {
  vi.stubGlobal('innerHeight',605);
  button('compare').click();
  tick();
  vi.stubGlobal('innerHeight',555);
  now += 5001;
  tick();
  expect(root.dataset.state).toBe('reset');
  expect(el('#report-10000').querySelector('[data-result="failed"]')).toBeNull();
  fireEvent.resize(window);
  expect(root.dataset.state).toBe('reset');
});

it('смена DPR без resize в ручном режиме учитывается при наведении и выборе Б', () => {
  vi.stubGlobal('devicePixelRatio',1.25);
  fireEvent.pointerMove(el('#stage'), {clientX:400,clientY:250});
  expect.soft(el<HTMLCanvasElement>('canvas.labels').width).toBe(1000);
  vi.stubGlobal('devicePixelRatio',1.5);
  button('variant-B').click();
  expect(el<HTMLCanvasElement>('canvas.labels').width).toBe(1200);
});

it('смена DPR после возврата фокуса без resize сбрасывает объём при повторе пары', () => {
  button('compare').click();
  tick();
  fireEvent.blur(window);
  fireEvent.focus(window);
  expect(root.dataset.state).toBe('interrupted');
  vi.stubGlobal('devicePixelRatio',1.25);
  button('resume').click();
  expect(root.dataset.state).toBe('reset');
  expect(button('resume').hidden).toBe(true);
  button('compare').click();
  expect(root.dataset.state).toBe('running');
  tick();
  expect(el<HTMLCanvasElement>('canvas.labels').width).toBe(1000);
});

it('смена DPR в ручном режиме без действий обновляет разрешение на каждом экране', () => {
  dispose();
  const media = new Map<string,EventTarget>();
  vi.stubGlobal('matchMedia',(query:string) => {
    const target = new EventTarget();
    media.set(query,target);
    return target;
  });
  dispose = mount(root);
  vi.stubGlobal('devicePixelRatio',1.25);
  media.get('(resolution: 1dppx)')?.dispatchEvent(new Event('change'));
  expect.soft(el<HTMLCanvasElement>('canvas.labels').width).toBe(1000);
  vi.stubGlobal('devicePixelRatio',1.5);
  media.get('(resolution: 1.25dppx)')?.dispatchEvent(new Event('change'));
  expect(el<HTMLCanvasElement>('canvas.labels').width).toBe(1200);
});

it('общий сбой при сверке отменяет предварительный выбор', () => {
  devices.unavailable.add('B');
  devices.omit = true;
  button('compare').click();
  until(() => root.dataset.state === 'invalid');
  expect(el('#report-10000').textContent).toContain('расходится');
  expect(el('#report-10000').textContent).not.toContain('Рекомендация');
  expect(button('continue').hidden || button('continue').disabled).toBe(true);
}, 60000);
