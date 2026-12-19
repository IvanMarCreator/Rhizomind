import './style.css';
import { auditFrame, verifyInput } from './audit.ts';
import { createCanvasRenderer } from './canvas.ts';
import { bindControls, defaultView } from './controls.ts';
import { FONT, makeFrame, type Area, type Frame, type Theme, type View } from './frame.ts';
import { item } from './item.ts';
import { drawLabels, makeManualFrame } from './labels.ts';
import { summarize, type Metrics, type Variant } from './measure.ts';
import { controlScene, makeScene, type Scene, type Volume } from './scene.ts';
import { applyAction, steps } from './scenario.ts';
import { browserClock, runSeries, type RunState, type Series, type Slot } from './series.ts';
import { createWebGLRenderer } from './webgl.ts';

const variants = ['A', 'B'] as const;
const names = {A:'А · Canvas 2D', B:'Б · WebGL 2'};
const renderers = {A:createCanvasRenderer, B:createWebGLRenderer};
const count = (n:number) => n.toLocaleString('ru-RU').replaceAll('\u00a0',' ');
const plural = new Intl.PluralRules('ru');
function quantity(n:number, one:string, few:string, many:string) {
  const form = plural.select(n);
  return count(n) + ' ' + (form === 'one' ? one : form === 'few' ? few : many);
}
const manualError = 'Владелец отметил ошибку изображения или управления';
const labelError = 'Потерян контекст общего слоя подписей';
const ms = (us:number) => (us / 1000).toFixed(3).replace('.', ',');
const themeName = (theme:Theme) => theme === 'light' ? 'Светлая' : 'Тёмная';
const phaseName = (slot:Slot) => slot.phase === 'warmup' ? 'Прогрев'
  : slot.phase === 'audit' ? 'Сверка' : 'Пара ' + slot.pair + ' из 5';
const statusName = {ok:'Готово', interrupted:'Прервано', failed:'Ошибка', cancelled:'Остановлено',
  reset:'Сброшено', invalid:'Недействительно'};
const resultName = {passed:'В пределах', slow:'Выше предела', reference:'Справочно',
  incomplete:'Не завершено', invalid:'Ошибка данных', failed:'Исключён'};

const markup = `
  <header>
    <div class="wordmark"><span aria-hidden="true">✳</span> Rhizomind</div>
    <h1>Сравнение графа</h1>
    <button id="theme"></button>
  </header>
  <div class="layout">
    <section class="graph" aria-label="Граф">
      <div class="toolbar">
        <div class="switch">
          <button id="variant-A">А · Canvas 2D</button><button id="variant-B">Б · WebGL 2</button>
        </div>
        <button id="reset-view">Общий вид</button>
      </div>
      <div id="stage" tabindex="0" role="region" aria-label="Граф. Масштаб клавишами плюс и минус, сдвиг стрелками, общий вид клавишей Home."></div>
      <div class="foot"><span id="counts"></span><span id="selection"></span><span id="zoom"></span></div>
    </section>
    <aside>
      <section class="card run">
        <h2 id="volume"></h2>
        <p id="status" role="status"></p>
        <progress aria-label="Ход сравнения" max="14" value="0"></progress>
        <button id="compare" class="primary">Сравнить</button>
        <button id="resume" class="primary" hidden>Повторить пару</button>
        <button id="stop" hidden>Остановить</button>
        <button id="continue" class="primary" hidden>Продолжить на 50 000</button>
        <p id="reserve">Запас не проверен</p>
      </section>
      <section class="card manual">
        <h2>Фильтры</h2>
        <div class="filters">
          <button data-filter="all">Весь граф</button><button data-filter="tag">Тег</button>
          <button data-filter="attachment">Вложение</button><button data-filter="isolated">Без связей</button>
          <button data-filter="search">Поиск</button><button data-filter="empty">Пусто</button>
        </div>
        <h2>Если граф отображается неверно</h2>
        <div class="reject">
          <button id="reject-A">Исключить А</button><button id="reject-B">Исключить Б</button>
        </div>
        <p id="problems" role="alert"></p>
      </section>
    </aside>
  </div>
  <p id="hint">Колесо меняет масштаб. Перетащите узел или фон. Сравните подписи обоих вариантов до запуска.</p>
  <div id="reports"></div>
`;

function areaInfo(area:Area) {
  return area.width + ' × ' + area.height + ' px · ' + Math.round(area.dpr * 100) + ' % · ' + themeName(area.theme);
}

function surface(stage:HTMLElement, variant:Variant, fail:(reason:string) => void, invalid:(reason:string) => void,
  compose = makeFrame) {
  const canvas = document.createElement('canvas');
  const overlay = document.createElement('canvas');
  overlay.className = 'labels';
  stage.replaceChildren(canvas, overlay);
  stage.dataset.variant = variant;
  const ctx = overlay.getContext('2d');
  if (!ctx) throw new Error('Недоступен общий слой подписей');
  let active = true;
  function lostLabels() {
    if (active) invalid(labelError);
  }
  overlay.addEventListener('contextlost',lostLabels);
  const renderer = renderers[variant](canvas, (reason) => {
    if (active) {
      active = false;
      fail(reason);
    }
  });
  // Новый кэш на попытку. Первое измерение каждой строки входит в её кадр.
  const widths = new Map<string,number>();
  const measure = (text:string) => {
    let width = widths.get(text);
    if (width === undefined) {
      width = ctx.measureText(text).width;
      widths.set(text,width);
    }
    return width;
  };
  return {
    draw(scene:Scene, view:View, replay:boolean) {
      if (!active) return;
      ctx.font = FONT;
      const frame = compose(scene,view,measure);
      const audit = replay ? auditFrame(frame) : undefined;
      renderer.draw(frame,audit);
      if (!active) return;
      drawLabels(ctx,frame,audit);
      return {frame, hash:audit?.finish()};
    },
    present(frame:Frame) {
      if (active) renderer.draw(frame);
    },
    dispose() {
      active = false;
      overlay.removeEventListener('contextlost',lostLabels);
      renderer.dispose();
      overlay.width = overlay.height = 0;
      canvas.remove();
      overlay.remove();
    },
  };
}

interface Run {
  volume: Volume;
  area: Area;
  preparation: number;
  input?: ReturnType<typeof verifyInput>;
  hashes: Partial<Record<Variant,string[]>>;
  failures: Map<Variant,string>;
  series?: Series;
  error?: string;
  state: RunState;
}

function paragraph(node:HTMLElement, text:string) {
  const p = document.createElement('p');
  p.textContent = text;
  node.append(p);
  return p;
}

function report(run:Run, host:HTMLElement) {
  const id = 'report-' + run.volume;
  const panel = host.querySelector<HTMLElement>('#' + id) ?? document.createElement('section');
  panel.id = id;
  panel.className = 'card report';
  panel.replaceChildren();
  if (!panel.isConnected) host.append(panel);
  const title = document.createElement('h2');
  title.textContent = 'Сводка · ' + count(run.volume) + ' узлов';
  panel.append(title);
  paragraph(panel,areaInfo(run.area) + ' · Подготовка ' + ms(run.preparation) + ' мс');
  const attempts = [...run.series?.attempts ?? []];
  // Ошибка ручной проверки исключает вариант из выбора, но не является ещё одной попыткой.
  const recordedCount = attempts.length;
  for (const [variant,reason] of run.failures) {
    if (!attempts.some((a) => a.variant === variant && a.status === 'failed')) {
      attempts.push({volume:run.volume,variant,phase:'audit',pair:6,order:variant === 'A' ? 1 : 2,
        times:[],status:'failed',reason});
    }
  }
  const summary = summarize(attempts);
  if (run.error || run.state === 'invalid') {
    paragraph(panel, 'Сравнение недействительно. ' + (run.error ?? 'Ошибка общей сверки.'));
  } else if (run.state !== 'complete') {
    paragraph(panel, 'Серия не завершена. Выбора нет.');
  } else if (run.volume === 50000) {
    paragraph(panel, 'Оценка запаса. Выбор на 10 000 остаётся прежним.');
  } else {
    const winner = summary.winner;
    paragraph(panel, winner ? 'Рекомендация · ' + names[winner] : 'Ни один вариант не прошёл проверку.');
    if (winner === 'B') paragraph(panel, 'Нужна запасная отрисовка при отказе WebGL 2.');
  }
  paragraph(panel, 'Вывод предварительный до проверки изображения, управления и встроенной графики на рабочем ноутбуке.');
  const table = document.createElement('table');
  const columns = ['Этап','Порядок','Вариант','Статус','Показ','Движения','Фильтры','Пауза','Масштаб','Сдвиг','Наведение','Узел'];
  const head = table.createTHead().insertRow();
  for (const column of columns) {
    const th = document.createElement('th');
    th.textContent = column;
    head.append(th);
  }
  function row(target:HTMLTableSectionElement, text:string[], m?:Metrics, movements:number[] = []) {
    const tr = target.insertRow();
    const numbers = m ? [m.first,m.motion,m.filters,m.pause,...movements].map(ms) : [];
    for (const value of [...text,...numbers]) tr.insertCell().textContent = value;
    return tr;
  }
  const body = table.createTBody();
  const nextRun = {A:0,B:0};
  for (const [index,a] of attempts.entries()) {
    const manual = index >= recordedCount || a.reason === manualError;
    const measured = a.phase === 'timed' && a.status === 'ok';
    const metrics = measured ? summary[a.variant].runs[nextRun[a.variant]++] : undefined;
    const status = statusName[a.status] + (measured || manual ? '' : ' · ' + a.times.length + '/251');
    const stage = manual ? 'Ручная проверка' : phaseName(a);
    const tr = row(body,[stage,manual ? '—' : String(a.order),names[a.variant],status],metrics,metrics?.movements);
    Object.assign(tr.dataset,{variant:a.variant, phase:manual ? 'manual' : a.phase, result:a.status});
    if (!metrics) {
      const cell = tr.insertCell();
      cell.colSpan = 8;
      cell.textContent = a.reason ?? (a.times.length ? 'Всего ' + ms(a.times.reduce((s,t) => s+t,0)) + ' мс' : '—');
    }
  }
  const foot = table.createTFoot();
  for (const variant of variants) {
    const v = summary[variant];
    row(foot,['Медиана','',names[variant],resultName[v.status]],v.medians ?? undefined);
  }
  paragraph(panel,'Время в мс. Для каждого движения указано 57-е из 60 значений по возрастанию. Для паузы важны все повторы.');
  const wrap = document.createElement('div');
  wrap.className = 'scroll';
  wrap.append(table);
  panel.append(wrap);
  if (run.input) {
    paragraph(panel,'Контрольные суммы · координаты ' + run.input.coordinates + ' · связи ' +
      run.input.edges + ' · действия ' + run.input.actions);
    for (const v of variants) {
      const hashes = run.hashes[v];
      if (!hashes?.length) continue;
      const details = document.createElement('details');
      const label = document.createElement('summary');
      label.textContent = names[v] + ' · сверка ' + hashes.length + ' из 251 кадров';
      details.append(label);
      paragraph(details,hashes.join(' '));
      panel.append(details);
    }
  }
}

export function mount(root:HTMLElement): () => void {
  root.innerHTML = markup;
  function byId<T extends HTMLElement = HTMLElement>(id:string) {
    const value = root.querySelector<T>('#' + id);
    if (!value) throw new Error('Отсутствует элемент ' + id);
    return value;
  }
  const button = (id:string) => byId<HTMLButtonElement>(id);
  const stage = byId('stage'), reports = byId('reports'), status = byId('status');
  const progress = root.querySelector('progress');
  const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
  let theme:Theme = media?.matches ? 'dark' : 'light';
  let state:RunState | 'idle' = 'idle';
  let variant:Variant = 'A';
  let volume: Volume = 10000;
  let scene = controlScene();
  let sample: ReturnType<typeof surface> | undefined;
  let manualFrame = 0;
  let presentation: {frame: Frame; cancel: () => void} | undefined;
  let lostFocus = false;
  let failures = new Map<Variant,string>();
  let run: Run | undefined;
  let removed = false;
  function area(): Area {
    const {width,height} = stage.getBoundingClientRect();
    return {width:Math.round(width), height:Math.round(height), dpr:window.devicePixelRatio, theme};
  }
  function same(a:Area,b:Area) {
    return a.width === b.width && a.height === b.height && a.dpr === b.dpr && a.theme === b.theme;
  }
  let view = defaultView(area());
  const busy = () => state === 'running' || state === 'interrupted';

  function controls() {
    root.dataset.state = state;
    root.dataset.volume = String(volume);
    root.dataset.theme = theme;
    byId('volume').textContent = (volume === 10000 ? 'Основной замер' : 'Запас') + ' · ' + count(volume);
    const done = state === 'complete';
    button('compare').hidden = busy() || done;
    button('compare').disabled = failures.size === 2;
    button('compare').textContent = state === 'reset' ? 'Начать объём заново' : 'Сравнить';
    button('stop').hidden = !busy();
    button('resume').hidden = state !== 'interrupted';
    button('continue').hidden = !done || volume === 50000;
    button('theme').textContent = theme === 'light' ? 'Тёмная тема' : 'Светлая тема';
    button('reset-view').disabled = busy() || failures.has(variant);
    for (const v of variants) {
      const locked = busy() || failures.has(v);
      button('variant-' + v).disabled = locked;
      button('variant-' + v).setAttribute('aria-pressed',String(v === variant));
      const canUndo = failures.get(v) === manualError &&
        !run?.series?.attempts.some((a) => a.variant === v && a.status === 'failed');
      button('reject-' + v).disabled = busy() || (failures.has(v) && !canUndo);
      button('reject-' + v).textContent = (canUndo ? 'Вернуть ' : 'Исключить ') + (v === 'A' ? 'А' : 'Б');
    }
    for (const filter of root.querySelectorAll<HTMLButtonElement>('[data-filter]')) {
      filter.disabled = busy() || !done || failures.has(variant);
      filter.setAttribute('aria-pressed',String(filter.dataset.filter === view.filter));
    }
    byId('problems').textContent = [...failures].map(([v,msg]) => names[v] + ' · ' + msg).join('\n');
    byId('reserve').textContent = volume === 10000 || !done ? 'Запас не проверен' : 'Замер запаса завершён';
    byId('hint').textContent = busy() ? 'Оставьте окно на переднем плане. Esc останавливает проверку.'
      : 'Колесо меняет масштаб. Перетащите узел или фон. Сравните оба варианта вручную.';
    stage.tabIndex = busy() ? -1 : 0;
  }

  function closeSample() {
    presentation?.cancel();
    presentation = undefined;
    sample?.dispose();
    sample = undefined;
  }

  function reject(v:Variant, reason:string) {
    if (busy() || removed || failures.has(v)) return;
    failures.set(v,reason);
    if (v === variant) {
      closeSample();
      stage.replaceChildren();
      status.textContent = names[v] + ' исключён. ' + reason;
    }
    if (run) report(run,reports);
    controls();
  }

  function showNumbers(frame:Frame) {
    Object.assign(stage.dataset,{nodes:frame.nodes.length,edges:frame.edges.length/2,
      selected:frame.selected ?? '',zoom:view.zoom,frame:++manualFrame});
    byId('counts').textContent = quantity(frame.nodes.length,'узел','узла','узлов') + ' · ' +
      quantity(frame.edges.length/2,'связь','связи','связей');
    let selection = '';
    if (frame.selected !== null) {
      const total = item(scene.degree,frame.selected);
      // В маске подсвечены соседи и сам выбранный узел.
      const visible = view.filter === 'all' || !total ? '' :
        count(frame.nodes.reduce((sum,id) => sum + item(frame.highlighted,id),0) - 1) + ' из ';
      selection = item(scene.names,frame.selected) + ' · ' + visible + quantity(total,'сосед','соседа','соседей');
    }
    byId('selection').textContent = selection;
    byId('zoom').textContent = Math.round(view.zoom*100) + ' %';
  }

  // На WebKitGTK слой WebGL может оставаться на предыдущем кадре до следующей
  // отправки. Только в ручном режиме один раз повторяем последний готовый кадр,
  // если за полный интервал между двумя вызовами rAF не было нового ввода.
  function presentLast(layer: ReturnType<typeof surface>, frame: Frame) {
    if (presentation) {
      presentation.frame = frame;
      return;
    }
    let seen = -1;
    const pending = {frame, cancel:browserClock.frame(check)};
    presentation = pending;
    function check() {
      if (presentation !== pending || sample !== layer || busy() || removed) return;
      if (seen !== manualFrame) {
        seen = manualFrame;
        pending.cancel = browserClock.frame(check);
        return;
      }
      presentation = undefined;
      try {
        layer.present(pending.frame);
      } catch (error) {
        manualInvalid(error instanceof Error ? error.message : 'Недоступна контрольная сцена');
      }
    }
  }

  function manual(next: View) {
    const dpr = window.devicePixelRatio;
    view = next.dpr === dpr ? next : {...next,dpr};
    if (busy() || failures.has(variant) || removed) return;
    const chosen = variant;
    try {
      if (!sample) {
        const fresh = surface(stage, chosen, (reason) => reject(chosen, reason), manualInvalid, makeManualFrame);
        if (failures.has(chosen)) { fresh.dispose(); return; }
        sample = fresh;
      }
      const painted = sample.draw(scene,view,false);
      if (painted) {
        showNumbers(painted.frame);
        if (chosen === 'B') presentLast(sample,painted.frame);
      }
    } catch (error) {
      manualInvalid(error instanceof Error ? error.message : 'Недоступна контрольная сцена');
    }
  }

  function manualInvalid(message:string) {
    closeSample();
    if (run) {
      run.error = message;
      state = run.state = 'invalid';
      report(run,reports);
      controls();
    }
    status.textContent = message;
  }

  function choose(v:Variant) {
    if (busy() || failures.has(v)) return;
    closeSample();
    variant = v;
    root.dataset.variant = v;
    manual({...view, selected:null, pointer:null, drag:null});
    controls();
  }

  function finish(current:Run, next:RunState) {
    if (removed || current !== run) return;
    for (const attempt of current.series?.attempts ?? []) {
      if (attempt.status === 'failed') failures.set(attempt.variant,attempt.reason ?? 'Сбой варианта');
    }
    state = current.state = next;
    controls();
    if (state === 'running') {
      button('stop').focus();
      return;
    }
    if (state === 'interrupted') {
      status.textContent = 'Окно потеряло фокус. Повторите прерванную пару целиком.';
      button('resume').focus();
      return;
    }
    root.dataset.phase = state === 'complete' ? 'manual' : 'control';
    if (progress && state === 'complete') progress.value = progress.max;
    status.textContent = {
      complete:'Сводка под графом. Проверьте каждый доступный вариант вручную.',
      invalid:'Ошибка сверки. Сравнение недействительно.',
      reset:'Изменились размер, тема или масштаб. Начните этот объём заново.',
      cancelled:'Остановлено. Доступны результаты завершённых попыток.',
    }[state];
    report(current,reports);
    if (state !== 'complete') scene = controlScene();
    view = defaultView(area());
    const available = variants.find((v) => !failures.has(v));
    if (available) choose(available);
    else {
      stage.replaceChildren();
      status.textContent = 'Оба варианта недоступны. Проверьте причины отказа.';
    }
    if (state === 'complete' && available) button('variant-' + available).focus();
    else if (state !== 'complete') button('compare').focus();
  }

  function begin(n:Volume) {
    if (busy() || removed) return;
    closeSample();
    if (volume !== n) failures = new Map();
    volume = n;
    state = 'running';
    root.dataset.phase = 'prepare';
    status.textContent = 'Подготовка данных';
    reports.querySelector('#report-' + volume)?.remove();
    byId('counts').textContent = count(volume) + ' узлов';
    byId('selection').textContent = '';
    byId('zoom').textContent = '';
    if (progress) progress.value = 0;
    controls();
    button('stop').focus();
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    const current:Run = {volume, area:area(), preparation:0, failures, hashes:{}, state};
    run = current;
    const actions = steps();
    const started = browserClock.now();
    try {
      scene = makeScene(n);
      current.input = verifyInput(scene,actions);
      current.preparation = Math.round((browserClock.now() - started)*1000);
    } catch (error) {
      current.error = error instanceof Error ? error.message : 'Ошибка проверки данных';
      finish(current,'invalid');
      return;
    }
    current.series = runSeries(volume,{
      clock:browserClock,
      environment() {
        // При минимальной высоте графа меняется только окно. Событие resize
        // может опоздать, поэтому сверяем обе величины до отсечки кадра.
        if (!same(current.area,area()) || window.innerWidth !== innerWidth || window.innerHeight !== innerHeight) return 'reset';
        return lostFocus || document.hidden || !document.hasFocus() ? 'blur' : 'ok';
      },
      before(slot) {
        root.dataset.phase = slot.phase;
        root.dataset.variant = slot.variant;
        variant = slot.variant;
        status.textContent = phaseName(slot) + ' · ' + names[variant] + ' · ' + slot.order + '/2';
        if (progress) progress.value = slot.pair*2 + slot.order-1;
        controls();
      },
      open(slot, fail) {
        const v = slot.variant;
        const problem = failures.get(v);
        if (problem) {
          fail(problem);
          return {draw() {}, dispose() {}};
        }
        const layer = surface(stage,v,(reason) => {
          current.failures.set(v,reason);
          fail(reason);
        }, (reason) => current.series?.invalidate(reason));
        let local = defaultView(current.area);
        const replay = slot.phase === 'audit';
        const hashes:string[] = [];
        if (replay) current.hashes[v] = hashes;
        return {
          draw(index) {
            if (index >= 0) local = applyAction(scene,local,item(actions,index));
            const result = layer.draw(scene,local,replay);
            if (result?.hash) {
              const other = current.hashes[v === 'A' ? 'B' : 'A'];
              if (other?.length === 251 && other[index+1] !== result.hash) {
                throw new Error('Списки рисования А и Б расходятся');
              }
              hashes.push(result.hash);
            }
          },
          dispose:layer.dispose,
        };
      },
      changed(next) { finish(current,next); },
    });
  }

  const events = new AbortController();
  const {signal} = events;
  function onClick(id:string, fn:()=>void) {
    button(id).addEventListener('click',fn,{signal});
  }
  for (const v of variants) {
    onClick('variant-' + v, () => choose(v));
    onClick('reject-' + v, () => {
      if (busy()) return;
      if (failures.get(v) !== manualError) return reject(v,manualError);
      failures.delete(v);
      if (run) report(run,reports);
      status.textContent = 'Проверьте изображение и управление.';
      choose(v);
    });
  }
  onClick('compare', () => begin(volume));
  onClick('stop', () => run?.series?.stop());
  onClick('resume', () => {
    lostFocus = !document.hasFocus();
    resize();
    run?.series?.resume();
  });
  onClick('continue', () => { if (state === 'complete' && volume === 10000) begin(50000); });
  function resize() {
    if (busy()) run?.series?.check();
    else {
      const size = area();
      if (!same(size,view)) manual({...view,...size,drag:null,pointer:null,selected:null});
    }
  }
  function setTheme(value:Theme) {
    theme = value;
    root.dataset.theme = theme;
    resize();
    controls();
  }
  media?.addEventListener('change',(e) => setTheme(e.matches ? 'dark' : 'light'),{signal});
  onClick('theme', () => setTheme(theme === 'light' ? 'dark' : 'light'));
  const unbind = bindControls(root,stage,{
    manual:() => busy() || failures.has(variant) ? undefined : {scene,view},
    update(next) {
      const changed = next.filter !== view.filter;
      manual(next);
      if (changed) controls();
    },
    resize,
    stop:() => run?.series?.stop(),
    focus(lost) {
      lostFocus = lost;
      resize();
    },
  });

  root.dataset.phase = 'control';
  status.textContent = 'Проверьте четыре подписи и выберите «Сравнить».';
  controls();
  view = defaultView(area());
  choose('A');
  return () => {
    removed = true;
    events.abort();
    unbind();
    run?.series?.stop();
    closeSample();
    root.replaceChildren();
  };
}

const app = document.getElementById('app');
if (app) mount(app);
