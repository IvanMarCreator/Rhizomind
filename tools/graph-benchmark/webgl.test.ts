import { expect, it } from 'vitest';
import { auditFrame } from './ui/audit.ts';
import { initialView, makeFrame, type Frame } from './ui/frame.ts';
import { item } from './ui/item.ts';
import { applyAction } from './ui/scenario.ts';
import { controlScene, makeScene } from './ui/scene.ts';
import { createWebGLRenderer } from './ui/webgl.ts';

type Batch = { ids: Uint32Array; count: number; width: number; color: string };

function rgb(r: number, g: number, b: number) {
  return '#' + [r, g, b].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
}

// В Node нет WebGL. Сохраняем аргументы на границе драйвера, включая снимки изменяемых буферов.
function device(fault?: 'context' | 'exception' | 'shader' | 'link') {
  const batches: Batch[] = [], failures: string[] = [], requested: string[] = [];
  const handles = new Set<object>();
  const create = () => {
    const handle = {};
    handles.add(handle);
    return handle;
  };
  const release = (handle: object) => handles.delete(handle);
  const uniforms = new Map<string, number>();
  const data = { positions: new Float32Array(), background: '', viewport: [] as number[],
    projection: [] as number[], clears: 0, lost: false, error: 0 };
  let ids = new Uint32Array(), color = '', components = 0;
  const gl = {
    ARRAY_BUFFER: 1, TRIANGLE_STRIP: 5, UNSIGNED_INT: 5125, FLOAT: 5126, NO_ERROR: 0,
    createShader: create, createProgram: create, createTexture: create, createBuffer: create,
    deleteShader: release, deleteProgram: release, deleteTexture: release, deleteBuffer: release,
    shaderSource() {}, compileShader() {}, attachShader() {}, linkProgram() {}, useProgram() {},
    getShaderParameter: () => fault !== 'shader', getProgramParameter: () => fault !== 'link',
    getUniformLocation: (_: object, name: string) => name,
    uniform1f(name: string, value: number) { uniforms.set(name, value); },
    uniform2f(_: string, x: number, y: number) { data.projection = [x, y]; },
    uniform3f(_: string, r: number, g: number, b: number) { color = rgb(r, g, b); },
    enable() {}, blendFunc() {}, bindTexture() {}, texParameteri() {}, bindBuffer() {},
    texImage2D(...args: unknown[]) { data.positions = (args[8] as Float32Array).slice(); },
    texSubImage2D(...args: unknown[]) { data.positions = (args[8] as Float32Array).slice(); },
    viewport(...args: number[]) { data.viewport = args; },
    clearColor(r: number, g: number, b: number) { data.background = rgb(r, g, b); },
    clear() { data.clears++; },
    bufferData(_: number, array: Uint32Array | Float32Array) {
      if (array instanceof Uint32Array) ids = array.slice();
    },
    vertexAttribPointer() {}, enableVertexAttribArray() {}, vertexAttribDivisor() {},
    vertexAttribIPointer(_index: number, size: number, type: number) {
      if (type !== gl.UNSIGNED_INT) throw new Error('Неверный тип номера');
      components = size;
    },
    drawArraysInstanced(mode: number, start: number, vertices: number, count: number) {
      expect([mode, start, vertices, count * components]).toEqual([gl.TRIANGLE_STRIP, 0, 4, ids.length]);
      batches.push({ ids, count, width: uniforms.get('lineWidth') ?? -1, color });
    },
    isContextLost: () => data.lost, getError: () => data.error, getExtension: () => null,
    get drawingBufferWidth(): number { return canvas.width; },
    get drawingBufferHeight(): number { return canvas.height; },
  };
  const canvas = Object.assign(new EventTarget(), {
    width: 300, height: 150,
    getContext(name: string) {
      requested.push(name);
      if (fault === 'exception') throw new Error('Сбой движка');
      return fault === 'context' ? null : gl;
    },
  }) as unknown as HTMLCanvasElement;
  const renderer = createWebGLRenderer(canvas, (reason) => failures.push(reason));
  return { renderer, canvas, data, uniforms, batches, failures, requested, handles };
}

const view = initialView(1001, 701, 1.25);
const measure = (s: string) => 8 * s.length;

function checkedDraw(device: ReturnType<typeof createWebGLRenderer>, frame: Frame) {
  const audit = auditFrame(frame);
  device.draw(frame, audit);
  for (const { id } of frame.labels) audit.label(id); // подписи проверяет Г3
  return audit.finish();
}

it('webglSubmitsEveryEdge', () => {
  const scene = makeScene(50000);
  const frame = makeFrame(scene, view, measure);
  const { renderer, batches, data, failures } = device();
  checkedDraw(renderer, frame);
  expect(failures).toEqual([]);
  expect(batches.map((b) => b.count)).toEqual([191001, 12500, 2500, 35000]);
  const edges = item(batches, 0).ids;
  expect(edges).toHaveLength(382002);
  expect(edges.every((id, i) => frame.edges[i] === id)).toBe(true);
  expect(batches.slice(1).map((b) => b.color)).toEqual(frame.palette.nodes);
  for (const [group, batch] of batches.slice(1).entries()) {
    const ids = frame.nodes.filter((id) => frame.color[id] === group);
    expect(batch.ids.every((id, i) => ids[i] === id)).toBe(true);
  }
  expect(frame.nodes.every((id) => data.positions[id * 4] === frame.x[id] &&
    data.positions[id * 4 + 1] === frame.y[id] && data.positions[id * 4 + 2] === frame.radius[id])).toBe(true);

  batches.length = 0;
  const drag = makeFrame(scene, applyAction(scene, view, { type: 'drag', step: 30 }), measure);
  checkedDraw(renderer, drag);
  expect(batches.slice(0, 2).map((b) => [b.count, b.width, b.color])).toEqual([
    [189992, 0.9375, frame.palette.edge], [1009, 2.1875, frame.palette.highlight],
  ]);
  expect(item(batches, 1).ids.filter((id) => id === 0)).toHaveLength(1009);
  expect(data.positions[0]).toBeCloseTo(600.6, 3);
  expect(batches.at(-1)).toMatchObject({ count: 1010, color: frame.palette.highlight });
  renderer.dispose();
});

it('темы, дробные размеры, пустая выдача, возврат и снятие подсветки', () => {
  const scene = controlScene();
  const { renderer, batches, data, canvas, uniforms, failures } = device();
  for (const [dpr, w, h] of [[1, 1001, 701], [1.25, 1251, 876], [2, 2002, 1402]] as const) {
    for (const theme of ['dark', 'light'] as const) {
      const current = initialView(1001, 701, dpr, theme);
      const selected = makeFrame(scene, { ...current, selected: 1 }, measure);
      checkedDraw(renderer, selected);
      expect([canvas.width, canvas.height]).toEqual([w, h]);
      expect(data.viewport).toEqual([0, 0, w, h]);
      expect(data.projection).toEqual([w, h]);
      expect(uniforms.get('dpr')).toBe(dpr);
      expect(data.background).toBe(selected.palette.background);
      expect(batches.map((b) => [b.count, b.width, b.color])).toEqual([
        [2, 0.75 * dpr, selected.palette.edge], [1, 1.75 * dpr, selected.palette.highlight],
        [2, 0, selected.palette.nodes[2]], [2, 0, selected.palette.highlight],
      ]);
      batches.length = 0;
      const clears = data.clears;
      checkedDraw(renderer, makeFrame(scene, { ...current, filter: 'empty' }, measure));
      expect(data.clears).toBe(clears + 1);
      expect(batches).toHaveLength(0);
      checkedDraw(renderer, makeFrame(scene, current, measure));
      expect(batches.map((b) => b.count)).toEqual([3, 1, 3]);
      batches.length = 0;
    }
  }
  expect(failures).toEqual([]);
  renderer.dispose();
});

it.each(['context', 'exception', 'shader', 'link'] as const)('contextLossIsTerminal при отказе %s', (fault) => {
  const { renderer, failures, requested, handles, canvas, batches } = device(fault);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatch(/WebGL/);
  expect(requested).toEqual(['webgl2']);
  expect(handles.size).toBe(0);
  renderer.draw(makeFrame(controlScene(), view, measure));
  canvas.dispatchEvent(new Event('webglcontextlost'));
  renderer.dispose();
  expect(failures).toHaveLength(1);
  expect(batches).toHaveLength(0);
});

it.each(['event', 'loss', 'error', 'dispose'])('contextLossIsTerminal во время перетаскивания (%s)', (fault) => {
  const scene = controlScene();
  const drag = makeFrame(scene, applyAction(scene, view, { type: 'drag', step: 10 }), measure);
  const { renderer, failures, data, handles, canvas, batches } = device();
  renderer.draw(drag);
  expect(batches.length).toBeGreaterThan(0);
  if (fault === 'event') canvas.dispatchEvent(new Event('webglcontextlost'));
  if (fault === 'loss') { data.lost = true; renderer.draw(drag); }
  if (fault === 'error') { data.error = 1285; renderer.draw(drag); }
  if (fault === 'dispose') renderer.dispose();
  expect(failures).toHaveLength(fault === 'dispose' ? 0 : 1);
  expect(handles.size).toBe(0);
  batches.length = 0;
  renderer.draw(drag);
  renderer.dispose();
  canvas.dispatchEvent(new Event('webglcontextlost'));
  renderer.draw(drag);
  expect(batches).toHaveLength(0);
  expect(failures).toHaveLength(fault === 'dispose' ? 0 : 1);
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
});
