import type { Audit, Frame, RendererFactory } from './frame.ts';
import { item } from './item.ts';
import { fragmentShader, vertexShader } from './shaders.ts';

type GL = WebGL2RenderingContext;
type Batch = { ids: Uint32Array; ends: 1 | 2 };
const ROW = 256;
const lostMessage = 'Потерян контекст WebGL 2';
class GraphicsError extends Error {}

function required<T>(value: T | null): T {
  if (value === null) throw new GraphicsError('Не удалось создать ресурсы WebGL 2');
  return value;
}

function rgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function check(gl: GL) {
  if (gl.isContextLost()) throw new GraphicsError(lostMessage);
  if (gl.getError() !== gl.NO_ERROR) throw new GraphicsError('Ошибка отрисовки WebGL 2');
}

function prepare(gl: GL, cleanup: (() => void)[]) {
  const program = required(gl.createProgram());
  cleanup.push(() => { gl.useProgram(null); gl.deleteProgram(program); });
  function attach(type: number, source: string) {
    const shader = required(gl.createShader(type));
    try {
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new GraphicsError('Не удалось собрать шейдер WebGL 2');
      }
      gl.attachShader(program, shader);
    } finally {
      gl.deleteShader(shader);
    }
  }
  attach(gl.VERTEX_SHADER, vertexShader);
  attach(gl.FRAGMENT_SHADER, fragmentShader);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new GraphicsError('Не удалось связать шейдеры WebGL 2');
  }
  gl.useProgram(program);
  const uniform = (name: string) => required(gl.getUniformLocation(program, name));
  const viewport = uniform('viewport'), dpr = uniform('dpr');
  const color = uniform('color'), lineWidth = uniform('lineWidth');
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  const corners = required(gl.createBuffer());
  cleanup.push(() => gl.deleteBuffer(corners));
  gl.bindBuffer(gl.ARRAY_BUFFER, corners);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const instances = required(gl.createBuffer());
  cleanup.push(() => gl.deleteBuffer(instances));
  gl.bindBuffer(gl.ARRAY_BUFFER, instances);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribDivisor(1, 1);

  // Одна таблица координат на кадр. Перемещение узла меняет сразу все его связи.
  const texture = required(gl.createTexture());
  cleanup.push(() => gl.deleteTexture(texture));
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  check(gl);
  let positions = new Float32Array();
  let groups = new Uint32Array();

  return (frame: Frame, submitted?: Batch[]) => {
    const { nodes, edges, selected, palette } = frame;
    const { drawingBufferWidth: w, drawingBufferHeight: h } = gl;
    gl.viewport(0, 0, w, h);
    gl.uniform2f(viewport, w, h);
    gl.uniform1f(dpr, frame.dpr);
    gl.clearColor(...rgb(palette.background), 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!nodes.length) return positions;

    const rows = Math.ceil(frame.x.length / ROW);
    const allocate = positions.length !== ROW * rows * 4;
    if (allocate) positions = new Float32Array(ROW * rows * 4);
    for (let i = 0; i < nodes.length; i++) {
      const id = item(nodes, i);
      positions[id * 4] = item(frame.x, id);
      positions[id * 4 + 1] = item(frame.y, id);
      positions[id * 4 + 2] = item(frame.radius, id);
    }
    if (allocate) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, ROW, rows, 0, gl.RGBA, gl.FLOAT, positions);
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, ROW, rows, gl.RGBA, gl.FLOAT, positions);
    }

    function submit(ids: Uint32Array, hex: string, width = 0) {
      if (!ids.length) return;
      const ends = width ? 2 : 1;
      gl.uniform3f(color, ...rgb(hex));
      gl.uniform1f(lineWidth, width * frame.dpr);
      gl.bufferData(gl.ARRAY_BUFFER, ids, gl.STREAM_DRAW);
      gl.vertexAttribIPointer(1, ends, gl.UNSIGNED_INT, 0, 0);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, ids.length / ends);
      submitted?.push({ ids, ends });
    }

    // Обычные рёбра можно передать без копирования. При подсветке заполняем
    // две части буфера навстречу друг другу, затем группируем узлы по цветам.
    const start = selected === null ? 0 : edges.length;
    if (groups.length < start + nodes.length) groups = new Uint32Array(start + nodes.length);
    if (selected === null) {
      submit(edges, palette.edge, frame.lineWidth);
    } else {
      let normal = 0, active = start;
      for (let i = 0; i < edges.length; i += 2) {
        const a = item(edges, i), b = item(edges, i + 1);
        if (a === selected || b === selected) {
          groups[--active] = b;
          groups[--active] = a;
        } else {
          groups[normal++] = a;
          groups[normal++] = b;
        }
      }
      submit(groups.subarray(0, normal), palette.edge, frame.lineWidth);
      submit(groups.subarray(active, start), palette.highlight, frame.highlightWidth);
    }
    let next = start;
    const colors = [...palette.nodes, palette.highlight];
    for (const [index, hex] of colors.entries()) {
      const begin = next;
      for (let i = 0; i < nodes.length; i++) {
        const id = item(nodes, i);
        if ((frame.highlighted[id] ? palette.nodes.length : frame.color[id]) === index) {
          groups[next++] = id;
        }
      }
      submit(groups.subarray(begin, next), hex);
    }
    return positions;
  };
}

// Вне замера сверяем переданные в WebGL диапазоны и записи таблицы позиций.
// Ошибка общей сверки делает недействительным сравнение обоих вариантов.
function verify(frame: Frame, batches: Batch[], positions: Float32Array, audit: Audit) {
  for (const { ids, ends } of batches) {
    if (ends === 2) {
      for (let i = 0; i < ids.length; i += 2) audit.edge(item(ids, i), item(ids, i + 1));
    } else {
      for (const id of ids) {
        if (positions[id * 4] !== frame.x[id] || positions[id * 4 + 1] !== frame.y[id] ||
            positions[id * 4 + 2] !== frame.radius[id]) throw new Error('Расхождение координат узла');
        audit.node(id);
      }
    }
  }
}

export const createWebGLRenderer: RendererFactory = (canvas, onFailure) => {
  let gl: GL | null = null;
  let paint: ReturnType<typeof prepare> | undefined;
  const cleanup: (() => void)[] = [];
  let closed = false;
  function dispose() {
    if (closed) return;
    closed = true;
    canvas.removeEventListener('webglcontextlost', lost);
    paint = undefined;
    for (const release of cleanup) release();
    cleanup.length = 0;
    canvas.width = canvas.height = 0;
    if (gl && !gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
    gl = null;
  }
  function fail(reason: string) {
    if (closed) return;
    dispose();
    onFailure(reason);
  }
  function lost() { fail(lostMessage); }
  canvas.addEventListener('webglcontextlost', lost);
  try {
    gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false });
    if (!gl) throw new GraphicsError('WebGL 2 недоступен');
    paint = prepare(gl, cleanup);
  } catch (error) {
    fail(error instanceof GraphicsError ? error.message : 'Не удалось запустить WebGL 2');
  }
  return {
    draw(frame, audit) {
      if (!gl || !paint) return;
      const batches: Batch[] | undefined = audit ? [] : undefined;
      let positions: Float32Array;
      try {
        if (gl.isContextLost()) return lost();
        const w = Math.round(frame.width * frame.dpr), h = Math.round(frame.height * frame.dpr);
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
        if (gl.drawingBufferWidth !== w || gl.drawingBufferHeight !== h) {
          throw new GraphicsError('WebGL 2 не поддерживает размер холста');
        }
        positions = paint(frame, batches);
        check(gl);
      } catch (error) {
        return fail(error instanceof GraphicsError ? error.message : 'Сбой отрисовки WebGL 2');
      }
      if (audit && batches) verify(frame, batches, positions, audit);
    },
    dispose,
  };
};
