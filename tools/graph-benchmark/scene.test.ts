import { item } from './ui/item.ts';
import { expect, it } from 'vitest';
import { controlScene, makeScene, type Volume } from './ui/scene.ts';
import { initialView, makeFrame, project, type Audit, type Frame } from './ui/frame.ts';
import { applyAction, steps } from './ui/scenario.ts';
import { auditFrame, verifyInput } from './ui/audit.ts';

const width = (text: string) => text.length * 8;
const view = initialView(1000, 600);
const filters = ['all', 'tag', 'attachment', 'isolated', 'search', 'empty'] as const;

function counts(n: Volume) {
  const scene = makeScene(n);
  return filters.map((filter) => {
    const frame = makeFrame(scene, { ...view, filter }, width);
    return [frame.nodes.length, frame.edges.length / 2];
  });
}

it('fullGraphAndMasks', () => {
  expect(counts(10000)).toEqual([[10000,39001],[2500,2626],[1000,1051],[500,0],[51,147],[0,0]]);
  expect(counts(50000)).toEqual([[50000,191001],[12500,12126],[5000,4851],[2500,0],[51,147],[0,0]]);
  expect(makeScene(10000).degree[0]).toBe(1009);
  expect(steps()).toHaveLength(250);
});

it.each([10000, 50000] as const)('все пары и маски при %i узлах', (n) => {
  const scene = makeScene(n);
  const frame = makeFrame(scene, view, width);
  const active = n * 0.95;
  expect(project(scene, view, 0)).toEqual({ x: 500, y: 300 });
  const diameter = (axis: Float32Array) => Math.max(...axis.slice(0,100)) - Math.min(...axis.slice(0,100));
  expect(diameter(frame.x)).toBeCloseTo(diameter(frame.y), 3);
  expect(applyAction(scene, view, {type:'move', x:500, y:300}).selected).toBe(0);
  const expected = new Set<number>();
  const key = (a: number, b: number) => Math.min(a, b) * n + Math.max(a, b);
  for (let i = 0; i < active; i++) {
    const start = i - i % 100;
    for (let j = start; j < i; j++) {
      if (i - j <= 3 || i - j >= 97) expected.add(key(i, j));
    }
    expected.add(key(i, i < 100 ? active - 100 + i : i - 100));
  }
  for (let i = 200; i <= 1200; i++) expected.add(key(0, i));
  const degree = new Uint32Array(n);
  for (let i = 0; i < frame.edges.length; i += 2) {
    const a = item(frame.edges, i), b = item(frame.edges, i + 1);
    if (a === b || !expected.delete(key(a, b))) throw new Error('Посторонняя или повторная связь');
    degree[a] = item(degree, a) + 1;
    degree[b] = item(degree, b) + 1;
  }
  expect(expected.size).toBe(0);
  expect(degree.every((value, id) => value === scene.degree[id])).toBe(true);
  expect([0, 1, 2].map((color) => frame.color.filter((value) => value === color).length))
    .toEqual(n === 10000 ? [2500,500,7000] : [12500,2500,35000]);
  expect(frame.nodes.every((id) => item(frame.x, id) > 0 && item(frame.y, id) > 0 &&
    item(frame.x, id) < view.width && item(frame.y, id) < view.height)).toBe(true);
  expect(frame.radius[0]).toBeGreaterThan(item(frame.radius, 1));
  expect(frame.radius[1]).toBeGreaterThan(item(frame.radius, n - 1));
  const choices = [(i: number) => i % 4 === 0, (i: number) => i % 10 === 0,
    (i: number) => i >= active, (i: number) => i <= 50];
  choices.forEach((keep, i) => {
    const filtered = makeFrame(scene, { ...view, filter: item(filters, i + 1) }, width);
    expect(filtered.nodes.every(keep)).toBe(true);
    expect(filtered.edges.every(keep)).toBe(true);
  });
  expect(verifyInput(scene, steps()).actions).toMatch(/^[0-9a-f]{8}$/u);
});

it('проверка входа ловит изменение координат, пары и действия', () => {
  const scene = makeScene(10000);
  scene.x[1] = item(scene.x, 1) + 0.001;
  expect(() => verifyInput(scene, steps())).toThrow();
  const wrongEdge = makeScene(10000);
  wrongEdge.edges[2] = 14;
  expect(() => verifyInput(wrongEdge, steps())).toThrow();
  expect(() => verifyInput(makeScene(10000), [...steps()].reverse())).toThrow();
});

it('сценарий возвращается в исходное состояние и перемещает все концы связей', () => {
  const scene = makeScene(10000);
  let current = view;
  const at = (i: number) => makeFrame(scene, current = applyAction(scene, current, item(steps(), i)), width);
  for (let i = 0; i < 250; i++) {
    const frame = at(i);
    if (i === 29) expect(current.zoom).toBe(4);
    if (i === 89) expect(frame.x[0]).toBe(750);
    if (i < 60) expect([frame.x[0], frame.y[0]]).toEqual([500, 300]);
    if (i >= 120 && i < 180) {
      expect(frame.selected).toBe(i % 2 === 0 ? 0 : null);
      expect(frame.highlighted.filter(Boolean)).toHaveLength(i % 2 === 0 ? 1010 : 0);
    }
    if (i === 209) {
      expect(frame.x[0]).toBe(600);
      expect(frame.edges.filter((id) => id === 0)).toHaveLength(1009);
    }
    if (i >= 240 && i % 2 === 0) expect(current.filter).toBe(filters[1 + (i - 240) / 2]);
    if ([59, 119, 179, 239].includes(i) || (i > 240 && i % 2 === 1)) {
      expect([frame.x[0], frame.y[0], current.zoom, current.filter, frame.selected])
        .toEqual([500, 300, 1, 'all', null]);
    }
  }
});

it('ручное управление использует координаты CSS, приоритет выбранного и непересекающиеся подписи', () => {
  const scene = controlScene();
  const control = initialView(760, 540, 1.25, 'dark');
  const frame = makeFrame(scene, control, width);
  expect(frame.labels.map((label) => label.text).sort()).toEqual(['Узел 0', 'Ёж', 'Йога', 'Note 42'].sort());
  const p = { x: item(frame.x, 2), y: item(frame.y, 2) };
  const hovered = applyAction(scene, control, { type: 'move', ...p });
  expect(makeFrame(scene, hovered, width).labels[0]?.id).toBe(2);
  const down = applyAction(scene, hovered, { type: 'down', ...p });
  const dragged = applyAction(scene, down, { type: 'move', ...p, x: p.x + 50 });
  expect(makeFrame(scene, dragged, width).x[2]).toBeCloseTo(p.x + 50);
  const zoomed = applyAction(scene, hovered, { type: 'zoom', ...p, factor: 2 });
  expect(makeFrame(scene, zoomed, width).x[2]).toBeCloseTo(p.x);
  const labels = makeFrame(makeScene(50000), control, width).labels;
  expect(labels.length).toBeLessThanOrEqual(24);
  expect(labels[0]?.id).toBe(0);
  for (const [i, a] of labels.entries()) for (const b of labels.slice(i + 1)) {
    expect(a.x + a.width <= b.x || b.x + b.width <= a.x ||
      a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
  }
});

function submit(frame: Frame, audit: Audit) {
  for (const id of frame.nodes) audit.node(id);
  for (let i = 0; i < frame.edges.length; i += 2) audit.edge(item(frame.edges, i), item(frame.edges, i + 1));
  for (const label of frame.labels) audit.label(label.id);
}

it('сверка в точке рисования замечает пропуск, замену и повторы', () => {
  const frame = makeFrame(controlScene(), view, width);
  const correct = auditFrame(frame);
  submit(frame, correct);
  expect(correct.finish()).toMatch(/^[0-9a-f]{8}$/u);
  for (const wrong of [
    { ...frame, nodes: frame.nodes.slice(1) },
    { ...frame, edges: frame.edges.slice(2) },
    { ...frame, labels: frame.labels.slice(1) },
    { ...frame, nodes: new Uint32Array([0, 1, 2, 2]) },
    { ...frame, edges: new Uint32Array([0, 0]) },
  ]) {
    const audit = auditFrame(frame);
    expect(() => { submit(wrong, audit); audit.finish(); }).toThrow();
  }
});
