import { expect, it } from 'vitest';
import { auditFrame } from './ui/audit.ts';
import { createCanvasRenderer } from './ui/canvas.ts';
import { initialView, makeFrame, type Frame } from './ui/frame.ts';
import { item } from './ui/item.ts';
import { drawLabels, makeManualFrame } from './ui/labels.ts';
import { applyAction } from './ui/scenario.ts';
import { controlScene, makeScene } from './ui/scene.ts';

const measure = (text: string) => 7 * text.length;
const view = initialView(1001, 701);

// В Node нет растеризации Canvas. Учитываем только пути, доведённые до stroke/fill.
function recorder() {
  const strokes: { count: number; color: string; width: number }[] = [];
  const fills: { count: number; color: string }[] = [];
  const texts: { text: string; color: string; x: number; y: number }[] = [];
  const rectangles: { color: string; x: number; y: number; width: number; height: number }[] = [];
  const clears: number[][] = [];
  let lines = 0, arcs = 0, startX = 0, startY = 0;
  let movedEnds = 0;
  const canvas = Object.assign(new EventTarget(), {
    width: 300, height: 150, style: {pointerEvents: ''},
    getContext: (kind: string): CanvasRenderingContext2D | null =>
      kind === '2d' ? ctx as unknown as CanvasRenderingContext2D : null,
  }) as unknown as HTMLCanvasElement;
  const ctx = {
    canvas, fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', transform: [] as number[],
    setTransform(...values: number[]) { this.transform = values; },
    clearRect(...values: number[]) { clears.push(values); texts.length = 0; rectangles.length = 0; },
    fillRect(x: number, y: number, width: number, height: number) {
      rectangles.push({ color: this.fillStyle, x, y, width, height });
    },
    fillText(text: string, x: number, y: number) { texts.push({text, x, y, color: this.fillStyle}); },
    beginPath() { lines = arcs = 0; },
    moveTo(x: number, y: number) { startX = x; startY = y; },
    lineTo(x: number, y: number) {
      lines++;
      if ((Math.abs(startX - 600.6) < 0.0001 && startY === 350.5) ||
          (Math.abs(x - 600.6) < 0.0001 && y === 350.5)) movedEnds++;
    },
    arc(x: number, y: number, r: number, begin: number, end: number) {
      if (startX !== x + r || startY !== y || r <= 0 || end - begin !== 2 * Math.PI) {
        throw new Error('Узел не нарисован отдельным кругом');
      }
      arcs++;
    },
    stroke() { strokes.push({ count: lines, color: this.strokeStyle, width: this.lineWidth }); },
    fill() { fills.push({ count: arcs, color: this.fillStyle }); },
  };
  return {canvas, ctx, context: ctx as unknown as CanvasRenderingContext2D,
    strokes, fills, texts, clears, rectangles, movedEnds: () => movedEnds};
}

const fail = (reason: string) => { throw new Error(reason); };
const count = (batches: {count:number; color:string}[], color?: string) =>
  batches.reduce((sum, b) => sum + (color === undefined || b.color === color ? b.count : 0), 0);

it('canvasDrawsWholeFrame', () => {
  const graph = recorder(), labels = recorder();
  const renderer = createCanvasRenderer(graph.canvas, fail);
  const scene = makeScene(10000);
  const drag = applyAction(scene, view, {type: 'drag', step: 30});
  const frame = makeFrame(scene, drag, measure);
  const audit = auditFrame(frame);
  renderer.draw(frame, audit);
  drawLabels(labels.context, frame, audit);
  expect(audit.finish()).toMatch(/^[0-9a-f]{8}$/);
  expect(count(graph.strokes)).toBe(39001);
  expect(count(graph.strokes, frame.palette.highlight)).toBe(1009);
  expect(graph.movedEnds()).toBe(1009);
  expect(graph.strokes.at(-1)).toMatchObject({color: frame.palette.highlight, width: 1.75});
  expect(count(graph.fills)).toBe(10000);
  expect(count(graph.fills, frame.palette.highlight)).toBe(1010);
  expect(labels.texts).toHaveLength(24);
  expect(labels.texts[0]?.text).toBe('Узел 0');
  for (const [i, a] of labels.rectangles.entries()) {
    for (const b of labels.rectangles.slice(i + 1)) {
      expect(a.x + a.width <= b.x || b.x + b.width <= a.x ||
        a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
    }
  }
  graph.strokes.length = graph.fills.length = 0;
  renderer.draw(makeFrame(scene, view, measure));
  expect(count(graph.strokes, frame.palette.edge)).toBe(39001);
  expect(graph.strokes[0]?.width).toBe(0.75);
  expect(frame.palette.nodes.map(color => count(graph.fills, color))).toEqual([2500,500,7000]);
});

it.each([10000, 50000] as const)('подложки оставляют видимой подсветку при наведении · %i', n => {
  const scene = makeScene(n);
  for (const [w, h] of [[960, 540], [929, 432]] as const) {
    const start = initialView(w,h);
    const hover = applyAction(scene,start,{type:'move', x:w/2, y:h/2});
    const frame = makeManualFrame(scene,hover,measure);
    const normal = makeFrame(scene,hover,measure);
    expect(frame.selected).toBe(0);
    expect(frame.labels[0]?.id).toBe(0);
    expect(frame.labels.length).toBeLessThanOrEqual(24);
    if (n === 50000) expect(frame.labels).toHaveLength(24);
    expect(frame.labels.map(l => l.id)).toEqual(normal.labels.map(l => l.id)
      .filter(id => frame.labels.some(l => l.id === id)));
    const layer = recorder();
    drawLabels(layer.context,frame);
    const covered = frame.nodes.filter(id => frame.highlighted[id] && layer.rectangles.some(box => {
      const x = item(frame.x,id), y = item(frame.y,id), r = item(frame.radius,id);
      return x+r > box.x && x-r < box.x+box.width && y+r > box.y && y-r < box.y+box.height;
    }));
    expect(covered.length).toBe(0);
    expect(makeManualFrame(scene,applyAction(scene,hover,{type:'leave'}),measure).labels)
      .toEqual(makeFrame(scene,start,measure).labels);
  }
});

it.each([10000, 50000] as const)('при перетаскивании к границе не закрывает пучок связей · %i', n => {
  const scene = makeScene(n);
  const down = applyAction(scene,initialView(960,540,1.25,'dark'),{type:'down',x:480,y:270});
  for (const [x,y] of [[480,1],[480,539],[1,270],[959,270],[1,1],[959,1],[1,539],[959,539]] as const) {
    const frame = makeManualFrame(scene,applyAction(scene,down,{type:'move',x,y}),measure);
    const selected = item(frame.labels,0);
    expect(selected.id).toBe(0);
    expect(frame.highlighted.filter(Boolean)).toHaveLength(1010);
    for (const [i,a] of frame.labels.entries()) {
      expect(a.x >= 0 && a.y >= 0 && a.x+a.width <= frame.width && a.y+a.height <= frame.height).toBe(true);
      for (const b of frame.labels.slice(i+1)) {
        expect(a.x+a.width+2 <= b.x || b.x+b.width+2 <= a.x ||
          a.y+a.height <= b.y || b.y+b.height <= a.y).toBe(true);
      }
    }
    // У края надпись узла 0 по центру на лучах к соседям может скрыть все 1 009 связей.
    const samples = Array.from({length:501}, (_,i) => i / 500);
    const hits = frame.nodes.filter(id => frame.highlighted[id] && samples.some(t => {
      const px = x + (item(frame.x,id)-x)*t, py = y + (item(frame.y,id)-y)*t;
      return px >= selected.x-2 && px <= selected.x+selected.width+2 &&
        py >= selected.y-1 && py <= selected.y+selected.height+1;
    }));
    if (x === 480 || y === 270 || n === 50000) expect(hits.length).toBe(0);
    else expect(hits.length).toBeLessThan(1009);
    if (x !== 480 && y !== 270) {
      const cx = selected.x+selected.width/2, cy = selected.y+selected.height/2;
      const distance = (id:number) => (cx-item(frame.x,id))**2 + (cy-item(frame.y,id))**2;
      const target = distance(0);
      expect(frame.nodes.some(id => id !== 0 && distance(id) <= target)).toBe(false);
    }
  }
  for (const factor of [4,8,16]) {
    const zoom = applyAction(scene,down,{type:'zoom',x:480,y:270,factor});
    const frame = makeManualFrame(scene,zoom,measure);
    const a = item(frame.labels,0);
    expect(a.id).toBe(0);
    expect(frame.nodes.some(id => frame.highlighted[id] && item(frame.x,id) >= a.x-1 &&
      item(frame.x,id) <= a.x+a.width+1 && item(frame.y,id) >= a.y && item(frame.y,id) <= a.y+a.height))
      .toBe(false);
  }
});

it('emptyThenRestore', () => {
  const graph = recorder(), labels = recorder();
  const renderer = createCanvasRenderer(graph.canvas, fail);
  const scene = controlScene();
  function render(frame: Frame) {
    graph.strokes.length = graph.fills.length = 0;
    renderer.draw(frame);
    drawLabels(labels.context, frame);
  }
  for (const [dpr, width, height, theme] of [
    [1, 1001, 701, 'light'], [1.25, 1251, 876, 'dark'], [2, 2002, 1402, 'light'],
  ] as const) {
    const current = {...view, dpr, theme};
    const frame = makeFrame(scene, current, measure);
    render(frame);
    for (const layer of [graph, labels]) {
      expect([layer.canvas.width, layer.canvas.height]).toEqual([width, height]);
      expect(layer.ctx.transform).toEqual([dpr, 0, 0, dpr, 0, 0]);
    }
    expect(graph.rectangles.at(-1)).toEqual({color: frame.palette.background, x: 0, y: 0, width, height});
    expect(labels.canvas.style.pointerEvents).toBe('none');
    expect(labels.ctx.font).toBe(frame.font);
    expect(labels.texts.map(t => t.text)).toEqual(['Узел 0','Ёж','Йога','Note 42']);
    expect(labels.texts.every(t => t.color === frame.palette.text)).toBe(true);
    expect(labels.rectangles).toHaveLength(4);
    expect(labels.rectangles.every(r => r.color === frame.palette.background)).toBe(true);
    render(makeFrame(scene, {...current, filter: 'empty'}, measure));
    expect(labels.clears.at(-1)).toEqual([0, 0, width, height]);
    expect(labels.texts).toHaveLength(0);
    expect(count(graph.strokes) + count(graph.fills)).toBe(0);
    render(frame);
    expect(count(graph.strokes)).toBe(3);
    expect(count(graph.fills)).toBe(4);
    expect(labels.texts).toHaveLength(4);
  }
});

it.each(['null', 'исключение', 'потеря'])('останавливает только А при отказе контекста (%s)', mode => {
  const graph = recorder();
  if (mode === 'null') graph.canvas.getContext = () => null;
  if (mode === 'исключение') graph.canvas.getContext = () => { throw new Error('Сбой инициализации'); };
  const failures: string[] = [];
  const renderer = createCanvasRenderer(graph.canvas, reason => failures.push(reason));
  if (mode === 'потеря') graph.canvas.dispatchEvent(new Event('contextlost'));
  const frame = makeFrame(controlScene(), view, measure);
  renderer.draw(frame);
  renderer.dispose();
  graph.canvas.dispatchEvent(new Event('contextlost'));
  renderer.draw(frame);
  expect(failures).toHaveLength(1);
  expect(graph.fills).toHaveLength(0);
  expect(graph.canvas.width).toBe(0);
});
