import type { Audit, Frame, RendererFactory } from './frame.ts';
import { item } from './item.ts';

/** При дробном масштабе очищаем всю физическую поверхность, включая последний пиксель. */
export function prepareLayer(ctx: CanvasRenderingContext2D, frame: Frame, background?: string) {
  const { canvas } = ctx;
  const { dpr } = frame;
  const width = Math.round(frame.width * dpr), height = Math.round(frame.height * dpr);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
  } else ctx.clearRect(0, 0, width, height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

// Ограничиваем размер пути на плотной сцене. Каждое ребро и круг идут отдельным подконтуром.
const BATCH = 1024;
function drawEdges(ctx: CanvasRenderingContext2D, frame: Frame, highlight: boolean, audit?: Audit) {
  const { edges, x, y, selected, palette } = frame;
  ctx.lineCap = 'butt';
  ctx.lineWidth = highlight ? frame.highlightWidth : frame.lineWidth;
  ctx.strokeStyle = highlight ? palette.highlight : palette.edge;
  let pending = 0;
  for (let i = 0; i < edges.length; i += 2) {
    const a = item(edges, i), b = item(edges, i + 1);
    if ((a === selected || b === selected) !== highlight) continue;
    if (pending === 0) ctx.beginPath();
    ctx.moveTo(item(x, a), item(y, a));
    ctx.lineTo(item(x, b), item(y, b));
    audit?.edge(a, b);
    if (++pending === BATCH) {
      ctx.stroke();
      pending = 0;
    }
  }
  if (pending) ctx.stroke();
}

function drawNodes(ctx: CanvasRenderingContext2D, frame: Frame, color: number | null, audit?: Audit) {
  const { nodes, palette } = frame;
  ctx.fillStyle = color === null ? palette.highlight : item(palette.nodes, color);
  let pending = 0;
  for (let i = 0; i < nodes.length; i++) {
    const id = item(nodes, i);
    if ((frame.highlighted[id] ? null : frame.color[id]) !== color) continue;
    const x = item(frame.x, id), y = item(frame.y, id), radius = item(frame.radius, id);
    if (pending === 0) ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    audit?.node(id);
    if (++pending === BATCH) {
      ctx.fill();
      pending = 0;
    }
  }
  if (pending) ctx.fill();
}

export const createCanvasRenderer: RendererFactory = (canvas, onFailure) => {
  let stopped = false;
  function lose() {
    if (stopped) return;
    stopped = true;
    onFailure('Контекст Canvas 2D недоступен или потерян');
  }
  let ctx: CanvasRenderingContext2D | null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    ctx = null;
  }
  if (!ctx) lose();
  else canvas.addEventListener('contextlost', lose);
  return {
    draw(frame, audit) {
      if (stopped || !ctx) return;
      if (ctx.isContextLost?.()) return lose();
      prepareLayer(ctx, frame, frame.palette.background);
      drawEdges(ctx, frame, false, audit);
      if (frame.selected !== null) drawEdges(ctx, frame, true, audit);
      for (let color = 0; color < frame.palette.nodes.length; color++) {
        drawNodes(ctx, frame, color, audit);
      }
      if (frame.selected !== null) drawNodes(ctx, frame, null, audit);
    },
    dispose() {
      stopped = true;
      canvas.removeEventListener('contextlost', lose);
      canvas.width = canvas.height = 0;
    },
  };
};
