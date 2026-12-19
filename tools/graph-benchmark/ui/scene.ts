import { item } from './item.ts';
/** Синтетические данные замера. Все номера — индексы в исходной сцене. */
export type Volume = 10000 | 50000;
export const filters = ['all', 'tag', 'attachment', 'isolated', 'search', 'empty'] as const;
export type Filter = typeof filters[number];

export interface Subgraph {
  nodes: Uint32Array;
  edges: Uint32Array; // a0,b0,a1,b1,…
  priority: Uint32Array;
}

export interface Scene {
  n: number;
  aspect: number; // соотношение сторон сетки для круглых групп
  /** Доли ширины и высоты, отсчитанные от центра. */
  x: Float32Array;
  y: Float32Array;
  edges: Uint32Array;
  degree: Uint16Array;
  radius: Float32Array;
  color: Uint8Array;
  names: string[];
  masks: Record<Filter, Subgraph>;
}

function prepare(x: Float32Array, y: Float32Array, edges: Uint32Array, names: string[], aspect: number): Scene {
  const n = x.length;
  const degree = new Uint16Array(n);
  for (const id of edges) degree[id] = item(degree, id) + 1;
  const ids = Uint32Array.from({length: n}, (_, i) => i);
  const color = Uint8Array.from(ids, (i) => i % 4 === 0 ? 0 : i % 10 === 0 ? 1 : 2);
  const radius = Float32Array.from(degree, (d) => n === 4 ? 6 + 2*d : 0.65 + Math.log2(d + 1) * 0.35);
  function mask(accept: (id: number) => boolean): Subgraph {
    const nodes = ids.filter(accept);
    const priority = nodes.slice().sort((a,b) => item(degree, b) - item(degree, a) || a - b);
    const kept: number[] = [];
    for (let i = 0; i < edges.length; i += 2) {
      const a = item(edges, i), b = item(edges, i + 1);
      if (accept(a) && accept(b)) kept.push(a, b);
    }
    return {nodes, edges: Uint32Array.from(kept), priority};
  }
  const masks = {
    all: {nodes: ids, edges, priority: ids.slice().sort((a,b) => item(degree, b) - item(degree, a) || a - b)},
    tag: mask((i) => i % 4 === 0),
    attachment: mask((i) => i % 10 === 0),
    isolated: mask((i) => degree[i] === 0),
    search: mask((i) => i <= 50),
    empty: mask(() => false),
  };
  return {n, aspect, x, y, edges, degree, color, radius, names, masks};
}

export function makeScene(n: Volume): Scene {
  const m = n * 0.95;
  const x = new Float32Array(n), y = new Float32Array(n);
  const edges = new Uint32Array(2 * (4 * m + 1001));
  let index = 0;
  const columns = n === 10000 ? 13 : 25;
  const rows = Math.ceil(m / (100 * columns));
  // Сдвигаем нумерацию ячеек к центру. Округление устраняет разницу libm между ОС.
  const middle = Math.floor(rows / 2) * columns + Math.floor(columns / 2);
  for (let i = 0; i < m; i++) {
    const group = Math.floor(i / 100);
    const cell = (middle + group) % (columns * rows);
    const angle = (i % 100) * Math.PI / 50;
    const u = Math.round(4000 * Math.cos(angle)) / 10000;
    const v = Math.round(4000 * Math.sin(angle)) / 10000;
    x[i] = (cell % columns - Math.floor(columns / 2) + u - 0.4) / (columns + 1);
    y[i] = (Math.floor(cell / columns) - Math.floor(rows / 2) + v) * 0.8 / rows;
    for (let k = 1; k <= 3; k++) {
      edges[index++] = i;
      edges[index++] = group * 100 + (i + k) % 100;
    }
    edges[index++] = i;
    edges[index++] = (i + 100) % m;
  }
  for (let i = 200; i <= 1200; i++) {
    edges[index++] = 0;
    edges[index++] = i;
  }
  const strip = n === 10000 ? 100 : 250;
  for (let i = m; i < n; i++) {
    x[i] = ((i - m) % strip + 0.5) * 0.96 / strip - 0.48;
    y[i] = 0.42 + Math.floor((i - m) / strip) * 0.06 / ((n - m) / strip);
  }
  return prepare(x, y, edges, Array.from({length:n}, (_,i) => 'Узел ' + i), (columns + 1) * 0.8 / rows);
}

export function controlScene(): Scene {
  return prepare(new Float32Array([0,-0.3,0.28,0]), new Float32Array([0,-0.22,-0.22,0.25]),
    new Uint32Array([0,1,0,2,0,3]), ['Узел 0', 'Ёж', 'Йога', 'Note 42'], 1.4);
}
