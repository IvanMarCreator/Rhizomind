import { item } from './item.ts';
import type { Audit, Frame } from './frame.ts';
import { filters, type Scene } from './scene.ts';
import type { Action } from './scenario.ts';

// Эталоны, независимо перечисленные по группам, местам в группе и строкам полосы.
// FNV-1a по словам 32 бита. Для координат хешируется пара битовых образов Float32.
const reference = {
  10000: {coordinates:'ab4e167c', edges:'238326a5',
    counts:[[10000,39001],[2500,2626],[1000,1051],[500,0],[51,147],[0,0]]},
  50000: {coordinates:'342d079d', edges:'523a2745',
    counts:[[50000,191001],[12500,12126],[5000,4851],[2500,0],[51,147],[0,0]]},
};
const SEED = 2166136261;
const mix = (hash:number, value:number) => Math.imul(hash ^ value, 16777619);
const hex = (hash:number) => (hash >>> 0).toString(16).padStart(8,'0');
function textHash(text:string, hash = SEED) {
  for (let i = 0; i < text.length; i++) hash = mix(hash, text.charCodeAt(i));
  return hash;
}
function check(ok:boolean) {
  if (!ok) throw new Error('Состав графа или кадра расходится с эталоном');
}

export function verifyInput(scene: Scene, actions: readonly Action[]) {
  if (scene.n !== 10000 && scene.n !== 50000) throw new Error('Неизвестный объём');
  const expected = reference[scene.n];
  const x = new Uint32Array(scene.x.buffer, scene.x.byteOffset, scene.x.length);
  const y = new Uint32Array(scene.y.buffer, scene.y.byteOffset, scene.y.length);
  let coordinates = SEED;
  const degree = new Uint16Array(scene.n);
  for (const id of scene.edges) degree[id] = item(degree, id) + 1;
  for (let id = 0; id < scene.n; id++) {
    coordinates = mix(mix(coordinates,item(x, id)),item(y, id));
    check(degree[id] === scene.degree[id] && scene.color[id] === (id%4 === 0 ? 0 : id%10 === 0 ? 1 : 2));
  }
  const result = {coordinates:hex(coordinates), edges:hex(scene.edges.reduce(mix,SEED)),
    actions:hex(textHash(JSON.stringify(actions)))};
  check(result.coordinates === expected.coordinates && result.edges === expected.edges && result.actions === '32358fe2');
  const active = scene.n * 0.95;
  const include = [(i:number) => i < scene.n, (i:number) => i%4 === 0, (i:number) => i%10 === 0,
    (i:number) => i >= active, (i:number) => i <= 50, () => false];
  filters.forEach((name, k) => {
    const {nodes,edges} = scene.masks[name];
    const keep = item(include, k);
    check(nodes.length === item(expected.counts, k)[0] && edges.length === 2 * item(item(expected.counts, k), 1));
    let pos = 0;
    for (let id = 0; id < scene.n; id++) if (keep(id)) check(nodes[pos++] === id);
    pos = 0;
    for (let i = 0; i < scene.edges.length; i += 2) {
      const a = item(scene.edges, i), b = item(scene.edges, i+1);
      if (keep(a) && keep(b)) check(edges[pos++] === a && edges[pos++] === b);
    }
  });
  return result;
}

// Маска общая для всех кадров. Индекс пар нужен при группировке по цвету, один раз на маску.
const edgeMaps = new WeakMap<Uint32Array, Map<number, number>>();
const pair = (a:number,b:number) => Math.min(a,b) * 65536 + Math.max(a,b);
function edgeIndex(edges: Uint32Array) {
  let map = edgeMaps.get(edges);
  if (!map) {
    map = new Map();
    for (let i = 0; i < edges.length; i += 2) map.set(pair(item(edges, i),item(edges, i+1)),i/2);
    edgeMaps.set(edges, map);
  }
  return map;
}

/** За пределами таймера. Порядок заливки и направление рёбер могут отличаться.
 * Сначала проверяем точное соответствие примитивов, затем хешируем в порядке списка. */
export function auditFrame(frame: Frame): Audit & { finish(): string } {
  const {nodes,edges,labels} = frame;
  const pendingNodes = new Uint8Array(frame.x.length);
  for (const id of nodes) pendingNodes[id] = 1;
  const pendingLabels = new Set(labels.map((l) => l.id));
  const seen = new Uint8Array(edges.length/2);
  let nodeCount = 0, edgeCount = 0;
  return {
    node(id) {
      check(pendingNodes[id] === 1);
      pendingNodes[id] = 0;
      nodeCount++;
    },
    edge(a,b) {
      check(Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b >= 0 &&
        a < frame.x.length && b < frame.x.length);
      const pos = a === edges[2*edgeCount] && b === edges[2*edgeCount+1]
        ? edgeCount : edgeIndex(edges).get(pair(a,b));
      if (pos === undefined || seen[pos] !== 0) throw new Error('Посторонняя или повторная связь');
      seen[pos] = 1;
      edgeCount++;
    },
    label(id) { check(pendingLabels.delete(id)); },
    finish() {
      check(nodeCount === nodes.length && edgeCount * 2 === edges.length && pendingLabels.size === 0);
      let hash = mix(SEED, frame.selected ?? -1);
      const x = new Uint32Array(frame.x.buffer, frame.x.byteOffset, frame.x.length);
      const y = new Uint32Array(frame.y.buffer, frame.y.byteOffset, frame.y.length);
      for (const id of nodes) {
        hash = mix(mix(mix(hash,id),item(x, id)),item(y, id));
        hash = mix(mix(hash,item(frame.color, id)),item(frame.highlighted, id));
      }
      for (let i = 0; i < edges.length; i++) hash = mix(hash,item(edges, i));
      for (const l of labels) {
        hash = textHash(l.text, mix(hash,l.id));
        hash = mix(mix(hash,Math.round(l.x*1000)),Math.round(l.y*1000));
      }
      return hex(hash);
    },
  };
}
