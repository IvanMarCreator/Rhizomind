import { prepareLayer } from './canvas.ts';
import type { Audit, Frame } from './frame.ts';

/** Прозрачный верхний холст один и тот же для обоих способов рисования графа. */
export function drawLabels(ctx: CanvasRenderingContext2D, frame: Frame, audit?: Audit): void {
  if (ctx.isContextLost?.()) throw new Error('Потерян контекст общего слоя подписей');
  if (ctx.canvas.style.pointerEvents !== 'none') ctx.canvas.style.pointerEvents = 'none';
  prepareLayer(ctx, frame);
  ctx.font = frame.font;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const label of frame.labels) {
    // Между соседними подписями оставлено минимум 3 пикселя по горизонтали.
    ctx.fillStyle = frame.palette.background;
    ctx.fillRect(label.x - 1, label.y, label.width + 2, label.height);
    ctx.fillStyle = frame.palette.text;
    ctx.fillText(label.text, label.x, label.y + label.height / 2);
    audit?.label(label.id);
  }
}
