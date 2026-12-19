import { blockExternalDrops } from '../../../src/shell/externalDrop.ts';
import { initialView, type Area, type View } from './frame.ts';
import { applyAction, type Action } from './scenario.ts';
import { filters, type Scene } from './scene.ts';

interface Handlers {
  manual(): {scene:Scene; view:View} | undefined;
  update(view:View): void;
  stop(): void;
  resize(): void;
  focus(lost:boolean): void;
}

export function defaultView(area:Area) {
  return initialView(area.width, area.height, area.dpr, area.theme);
}

/** Кнопки используют обычные Tab, Enter и пробел. Клавиши графа действуют при фокусе на нём. */
export function bindControls(root:HTMLElement, stage:HTMLElement, handlers:Handlers) {
  const events = new AbortController();
  const {signal} = events;
  const removeBlock = blockExternalDrops(document);

  function dispatch(...actions: Action[]) {
    const state = handlers.manual();
    if (!state) return;
    const {scene} = state;
    let {view} = state;
    for (const action of actions) view = applyAction(scene,view,action);
    handlers.update(view);
  }
  function reset() {
    const state = handlers.manual();
    if (state) handlers.update(defaultView(state.view));
  }
  for (const filter of filters) {
    root.querySelector('[data-filter="' + filter + '"]')?.addEventListener('click',
      () => dispatch({type:'filter',filter}), {signal});
  }
  root.querySelector('#reset-view')?.addEventListener('click', reset, {signal});
  function point(e:MouseEvent) {
    const rect = stage.getBoundingClientRect();
    return {x: e.clientX - rect.left, y: e.clientY - rect.top};
  }
  stage.addEventListener('pointerdown', (e) => {
    if (!handlers.manual() || e.button !== 0) return;
    stage.setPointerCapture?.(e.pointerId);
    dispatch({type:'down', ...point(e)});
  }, {signal});
  stage.addEventListener('pointermove', (e) => {
    if (handlers.manual()?.view.drag && !(e.buttons & 1)) dispatch({type:'leave'});
    dispatch({type:'move', ...point(e)});
  }, {signal});
  stage.addEventListener('lostpointercapture', () => {
    if (handlers.manual()?.view.drag) dispatch({type:'leave'});
  }, {signal});
  stage.addEventListener('pointerup', (e) => dispatch({type:'up', ...point(e)}), {signal});
  stage.addEventListener('pointercancel', () => dispatch({type:'leave'}), {signal});
  stage.addEventListener('pointerleave', () => {
    if (!handlers.manual()?.view.drag) dispatch({type:'leave'});
  }, {signal});
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    dispatch({type:'zoom', ...point(e), factor: e.deltaY < 0 ? 1.2 : 1/1.2});
  }, {passive:false,signal});
  stage.addEventListener('keydown', (e) => {
    const state = handlers.manual();
    if (!state) return;
    const {width,height} = state.view;
    if (['+','=','-'].includes(e.key)) {
      dispatch({type:'zoom',x:width/2,y:height/2,factor:e.key === '-' ? 1/1.2 : 1.2});
    } else if (e.key === 'Home') reset();
    else if (e.key.startsWith('Arrow')) {
      const x = e.key === 'ArrowRight' ? 32 : e.key === 'ArrowLeft' ? -32 : 0;
      const y = e.key === 'ArrowDown' ? 32 : e.key === 'ArrowUp' ? -32 : 0;
      // Начинаем вне области узлов, чтобы стрелки двигали только камеру.
      dispatch({type:'down', x:-1e6, y:-1e6}, {type:'up', x:-1e6+x, y:-1e6+y}, {type:'leave'});
    } else return;
    e.preventDefault();
  }, {signal});
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') handlers.stop();
  }, {signal});
  window.addEventListener('blur', () => handlers.focus(true), {signal});
  window.addEventListener('focus', () => handlers.focus(false), {signal});
  document.addEventListener('visibilitychange', () => handlers.focus(document.hidden), {signal});
  window.addEventListener('resize', handlers.resize, {signal});
  // При переносе между экранами разрешение может измениться без resize.
  function watchScale() {
    if (typeof matchMedia !== 'function') return;
    const media = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    media.addEventListener('change', () => {
      watchScale();
      handlers.resize();
    }, {signal,once:true});
  }
  watchScale();
  const watcher = typeof ResizeObserver === 'function' ? new ResizeObserver(handlers.resize) : null;
  watcher?.observe(stage);
  return () => {
    watcher?.disconnect();
    events.abort();
    removeBlock();
  };
}
