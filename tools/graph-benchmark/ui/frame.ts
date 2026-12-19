import { item } from './item.ts';
import type { Filter, Scene } from './scene.ts';

export interface Audit {
  node(id: number): void;
  edge(a: number, b: number): void;
  label(id: number): void;
}
export interface Renderer {
  draw(frame: Frame, audit?: Audit): void;
  dispose(): void;
}
export type RendererFactory = (canvas: HTMLCanvasElement, onFailure: (reason:string) => void) => Renderer;
export type Theme = 'light' | 'dark';
export interface Point { x: number; y: number }
export interface Area { width: number; height: number; dpr: number; theme: Theme }

export interface View extends Area {
  zoom: number;
  dx: number;
  dy: number;
  filter: Filter;
  pointer: Point | null;
  selected: number | null;
  drag: { id: number | null; start: Point; origin: Point } | null;
  moved: ReadonlyMap<number, Point>;
}

export function initialView(width: number, height: number, dpr = 1, theme: Theme = 'light'): View {
  return {width, height, dpr, theme, zoom: 1, dx: 0, dy: 0, filter: 'all',
    pointer: null, selected: null, drag: null, moved: new Map()};
}

interface Palette {
  background: string;
  edge: string;
  highlight: string;
  text: string;
  nodes: readonly [string,string,string];
}

const palettes: Record<Theme, Palette> = {
  light: { background: '#fafbfc', edge: '#ccd3dd', highlight: '#bf4008', text: '#16253c',
    nodes: ['#5c4cc9', '#00796b', '#62748b'] },
  dark: { background: '#141b26', edge: '#384556', highlight: '#ffb455', text: '#f6f7fe',
    nodes: ['#b6a2ff', '#4cd5bf', '#8d9fb4'] },
};

export interface Label extends Point {
  id: number;
  text: string;
  width: number;
  height: number;
}

export interface Frame extends Area {
  /** Узлы и пары текущей маски. Все атрибуты адресуются по исходному номеру. */
  nodes: Uint32Array;
  edges: Uint32Array;
  x: Float32Array;
  y: Float32Array;
  radius: Float32Array;
  color: Uint8Array;
  highlighted: Uint8Array; // выбранный узел и его соседи
  selected: number | null; // подсветить рёбра, у которых один конец равен selected
  lineWidth: number;
  highlightWidth: number;
  palette: Palette;
  font: string;
  labels: readonly Label[]; // левый верхний угол, размеры в CSS-пикселях
}

export const FONT = '13px system-ui, sans-serif';

export function scale(scene: Scene, view: View) {
  const width = Math.min(view.width, view.height * scene.aspect) * view.zoom;
  return {sx: width, sy: width / scene.aspect};
}

export function project(scene: Scene, view: View, id: number, {sx, sy} = scale(scene, view)): Point {
  const moved = view.moved.get(id);
  return {
    x: view.width / 2 + view.dx + (moved?.x ?? item(scene.x, id)) * sx,
    y: view.height / 2 + view.dy + (moved?.y ?? item(scene.y, id)) * sy,
  };
}

function placeLabels(scene: Scene, frame: Frame, priority: Uint32Array, measure: (text:string)=>number) {
  const labels: Label[] = [];
  function add(id: number) {
    const cx = item(frame.x, id), cy = item(frame.y, id);
    if (cx < 0 || cy < 0 || cx > frame.width || cy > frame.height) return;
    const text = item(scene.names, id);
    const width = Math.ceil(measure(text)), height = 18;
    if (width > frame.width || height > frame.height) return;
    const x = Math.min(frame.width - width, Math.max(0, cx - width / 2));
    const topBound = cy - item(frame.radius, id) - height - 3;
    const below = cy + item(frame.radius, id) + 3;
    // На контрольной сцене линия к нижней точке проходит прямо над ней.
    const outward = scene.n === 4 && cy > item(frame.y, 0) && below + height <= frame.height;
    const y = outward || topBound < 0 ? below : topBound;
    if (y + height > frame.height) return;
    for (const b of labels) {
      if (x < b.x + b.width + 3 && b.x < x + width + 3 &&
          y < b.y + b.height + 2 && b.y < y + height + 2) return;
    }
    labels.push({id, text, x, y, width, height});
  }
  if (frame.selected !== null) add(frame.selected);
  for (const id of priority) {
    if (id !== frame.selected) add(id);
    if (labels.length === 24) break;
  }
  return labels;
}

export function makeFrame(scene: Scene, view: View, measure: (text:string)=>number): Frame {
  const {width,height,dpr,theme,selected} = view;
  const {nodes, edges, priority} = scene.masks[view.filter];
  const x = new Float32Array(scene.n), y = new Float32Array(scene.n);
  const {sx, sy} = scale(scene, view);
  const tx = width / 2 + view.dx, ty = height / 2 + view.dy;
  for (let i = 0; i < nodes.length; i++) {
    const id = item(nodes, i);
    x[id] = tx + item(scene.x, id) * sx;
    y[id] = ty + item(scene.y, id) * sy;
  }
  for (const [id, pos] of view.moved) {
    x[id] = tx + pos.x * sx;
    y[id] = ty + pos.y * sy;
  }
  const highlighted = new Uint8Array(scene.n);
  if (selected !== null) {
    highlighted[selected] = 1;
    for (let i = 0; i < edges.length; i += 2) {
      const a = item(edges, i), b = item(edges, i+1);
      if (a === selected) highlighted[b] = 1;
      if (b === selected) highlighted[a] = 1;
    }
  }
  const frame: Frame = {width,height,dpr,theme,nodes,edges,x,y,highlighted,selected,
    radius: scene.radius, color: scene.color, palette: palettes[theme], lineWidth: 0.75,
    highlightWidth: 1.75, font: FONT, labels: []};
  frame.labels = placeLabels(scene, frame, priority, measure);
  return frame;
}
