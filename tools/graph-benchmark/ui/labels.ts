import { prepareLayer } from './canvas.ts';
import { makeFrame, type Audit, type Frame, type Label } from './frame.ts';
import { item } from './item.ts';

/** Подсвеченные связи идут от выбранного узла к каждому соседу. Проверяем
 * пересечение отрезка с подложкой, расширенной на толщину линии и радиус
 * точки. Разделяющие оси — горизонталь, вертикаль и нормаль к отрезку. */
function overlap(frame: Frame, focus: Uint32Array, selected: number, label: Label, limit: number) {
  const cx = label.x + label.width/2, cy = label.y + label.height/2;
  const ax = item(frame.x,selected) - cx, ay = item(frame.y,selected) - cy;
  let score = 0;
  for (const id of focus) {
    const bx = item(frame.x,id) - cx, by = item(frame.y,id) - cy;
    const pad = Math.max(frame.highlightWidth/2, item(frame.radius,id)) + 1;
    const w = label.width/2 + 1 + pad, h = label.height/2 + pad;
    if (Math.min(ax,bx) > w || Math.max(ax,bx) < -w ||
        Math.min(ay,by) > h || Math.max(ay,by) < -h) continue;
    // При нехватке места важнее сохранить сами точки, затем как можно больше линий.
    if (Math.abs(bx) <= w && Math.abs(by) <= h) score += focus.length;
    if (Math.abs(ax*by - ay*bx) <= w*Math.abs(by-ay) + h*Math.abs(bx-ax)) score++;
    if (score >= limit) break;
  }
  return score;
}

/** После замера. Сохраняем порядок приоритетов. Второстепенную подпись
 * без места рядом пропускаем, обязательную подпись выбранного оставляем. */
export function makeManualFrame(...args: Parameters<typeof makeFrame>): Frame {
  const frame = makeFrame(...args);
  const selected = frame.selected;
  if (selected === null || frame.x.length === 4) return frame;
  const focus = frame.nodes.filter(id => frame.highlighted[id]);
  const placed: Label[] = [];
  for (const label of frame.labels) {
    const x = item(frame.x,label.id), y = item(frame.y,label.id), gap = item(frame.radius,label.id) + 3;
    const above = y - gap - label.height, below = y + gap;
    const candidates: Label[] = [];
    for (const offset of [0,6,12]) {
      candidates.push({...label,y:above-offset},{...label,y:below+offset});
    }
    if (label.id === selected) {
      // У верхней или нижней границы все связи могут идти внутрь поля.
      const sideY = Math.max(0,Math.min(y-label.height/2, frame.height-label.height));
      const left = x-gap-label.width, right = x+gap;
      for (const side of [left,right]) {
        for (const y of [sideY,above,below]) candidates.push({...label,x:side,y});
      }
      const offsets = [6,12,18,24];
      if (Math.min(x,frame.width-x) < label.width && Math.min(y,frame.height-y) < label.height) {
        // В пустом углу можно отступить вдоль края. Центр дальней подписи
        // должен быть ближе к выбранному узлу, чем к любой другой точке.
        const nearest2 = frame.nodes.reduce((d,id) => id === selected ? d :
          Math.min(d, (item(frame.x,id)-x)**2 + (item(frame.y,id)-y)**2), Infinity);
        const reach = Math.sqrt(Math.max(0, nearest2/4 - (sideY+label.height/2-y)**2));
        const offset = Math.min(2*label.width, reach-label.width/2-gap-1);
        if (offset > 24) offsets.push(offset);
      }
      for (const offset of offsets) {
        candidates.push({...label,x:left-offset,y:sideY},{...label,x:right+offset,y:sideY});
      }
    }
    let best: Label | undefined;
    let limit = label.id === selected ? Infinity : 1;
    for (const a of candidates) {
      if (a.x < 0 || a.y < 0 || a.x+a.width > frame.width || a.y+a.height > frame.height) continue;
      if (placed.some(b => a.x < b.x+b.width+3 && b.x < a.x+a.width+3 &&
        a.y < b.y+b.height+2 && b.y < a.y+a.height+2)) continue;
      const score = overlap(frame,focus,selected,a,limit);
      if (score >= limit) continue;
      best = a;
      limit = score;
      if (!score) break;
    }
    if (best) placed.push(best);
  }
  frame.labels = placed;
  return frame;
}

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
