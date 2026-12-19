import { item } from './item.ts';
import { filters, type Filter, type Scene } from './scene.ts';
import { project, scale, type Point, type View } from './frame.ts';

export type Action =
  | ({type:'move'|'down'|'up'} & Point)
  | ({type:'zoom'; factor:number} & Point)
  | {type:'leave'}
  | {type:'filter'; filter: Filter}
  | {type:'scale'|'pan'|'drag'; step:number}
  | {type:'hover'; center:boolean};

export function steps(): readonly Action[] {
  const actions: Action[] = [];
  for (const type of ['scale','pan','hover','drag'] as const) {
    for (let i = 1; i <= 60; i++) {
      actions.push(type === 'hover'
        ? {type, center: i % 2 === 1}
        : {type, step: i <= 30 ? i : 60 - i});
    }
  }
  for (const filter of filters.slice(1)) actions.push({type:'filter', filter}, {type:'filter', filter:'all'});
  return actions;
}

function hit(scene: Scene, view: View, point: Point) {
  let nearest: number | null = null;
  let distance = Infinity;
  const projection = scale(scene,view);
  const {nodes} = scene.masks[view.filter];
  for (let i = 0; i < nodes.length; i++) {
    const id = item(nodes, i);
    const pos = project(scene, view, id, projection);
    const d = (pos.x - point.x) ** 2 + (pos.y - point.y) ** 2;
    if (d < distance && d <= (item(scene.radius, id) + 1) ** 2) {
      if (d === 0) return id;
      nearest = id;
      distance = d;
    }
  }
  return nearest;
}

function down(scene: Scene, view: View, point: Point): View {
  const id = hit(scene,view,point);
  const origin = id === null ? {x:view.dx, y:view.dy}
    : view.moved.get(id) ?? {x: item(scene.x, id), y: item(scene.y, id)};
  return {...view, pointer: point, selected:id, drag: {id, start:point, origin}};
}

function move(scene: Scene, view: View, point: Point): View {
  if (!view.drag) return {...view, pointer:point, selected: hit(scene,view,point)};
  const {id,start,origin} = view.drag;
  const dx = point.x - start.x, dy = point.y - start.y;
  if (id === null) return {...view, pointer:point, dx:origin.x + dx, dy:origin.y + dy};
  const moved = new Map(view.moved);
  const {sx, sy} = scale(scene, view);
  moved.set(id, {x:origin.x + dx / sx, y:origin.y + dy / sy});
  return {...view, pointer:point, moved};
}

function zoom(view: View, anchor: Point, value: number): View {
  const target = Math.min(16, Math.max(0.25, value));
  const ratio = target / view.zoom;
  return {...view, zoom:target,
    dx: view.dx * ratio + (anchor.x - view.width/2) * (1 - ratio),
    dy: view.dy * ratio + (anchor.y - view.height/2) * (1 - ratio)};
}

export function applyAction(scene: Scene, view: View, action: Action): View {
  const center = {x:view.width/2,y:view.height/2};
  const free = {x:0, y:0};
  switch (action.type) {
    case 'filter': return {...view, filter:action.filter, selected:null, drag:null, pointer:null};
    case 'leave': return {...view, selected:null, drag:null, pointer:null};
    case 'zoom': return zoom(view, action, view.zoom * action.factor);
    case 'down': return down(scene,view,action);
    case 'move': return move(scene,view,action);
    case 'up': return {...move(scene,view,action), drag:null};
    case 'scale': return zoom(view, center, 1 + action.step / 10);
    case 'hover': return move(scene,view,action.center ? center : free);
    case 'pan':
    case 'drag': {
      const pan = action.type === 'pan';
      const start = pan ? free : center;
      const current = view.drag ? view : down(scene,view,start);
      const offset = view.width * (pan ? 0.25 : 0.1) * action.step / 30;
      const next = move(scene,current,{x:start.x + offset,y:start.y});
      return action.step === 0 ? {...next, selected:null, drag:null, pointer:null} : next;
    }
  }
}
