import { ANGLE_COS, ANGLE_SIN, ANGLED_ACTOR_SCALE, FLOOR_DEPTH_SCALE, projectOffset } from "./isometric.ts";
import { C, mix } from "./palette.ts";

type Point = [number, number];
export type FloorPoint = { x: number; y: number };

export function paintFace(g: CanvasRenderingContext2D, color: string, points: Point[]) {
  const [first, ...rest] = points;
  if (!first) return;
  g.fillStyle = color;
  g.beginPath();
  g.moveTo(...first);
  for (const point of rest) g.lineTo(...point);
  g.closePath();
  g.fill();
}

export function furniturePoint(anchor: FloorPoint, x: number, y: number, z = 0): Point {
  const [px, py] = projectOffset(x - anchor.x, y - anchor.y, z);
  return [anchor.x + px / ANGLED_ACTOR_SCALE, anchor.y + py / ANGLED_ACTOR_SCALE];
}

/** Furniture shares the floor's axes. Height raises every corner vertically. */
export function furniture(g: CanvasRenderingContext2D, anchor: FloorPoint) {
  const at = (x: number, y: number, z: number) => furniturePoint(anchor, x, y, z);
  function box(x: number, y: number, w: number, d: number, z: number, h: number, top: string, front: string = mix(top, C.ink, 0.18)) {
    const upper = z + h, right = x + w, near = y + d;
    paintFace(g, mix(front, C.ink, 0.29), [at(x, y, upper), at(x, near, upper), at(x, near, z), at(x, y, z)]);
    paintFace(g, front, [at(x, near, upper), at(right, near, upper), at(right, near, z), at(x, near, z)]);
    paintFace(g, top, [at(x, y, upper), at(right, y, upper), at(right, near, upper), at(x, near, upper)]);
  }
  function front(x: number, y: number, top: number, paint: (g: CanvasRenderingContext2D) => void) {
    const [px, py] = at(x, y, top), s = ANGLED_ACTOR_SCALE;
    g.save();
    g.transform(ANGLE_COS / s, -ANGLE_SIN * FLOOR_DEPTH_SCALE / s, 0, 1 / s, px, py);
    paint(g);
    g.restore();
  }
  function deck(x: number, y: number, height: number, paint: (g: CanvasRenderingContext2D) => void) {
    const [px, py] = at(x, y, height), s = ANGLED_ACTOR_SCALE;
    g.save();
    g.transform(ANGLE_COS / s, -ANGLE_SIN * FLOOR_DEPTH_SCALE / s, ANGLE_SIN / s, ANGLE_COS * FLOOR_DEPTH_SCALE / s, px, py);
    paint(g);
    g.restore();
  }
  function table(x: number, y: number, w: number, d: number, height: number, surface: string, leg: string, trim?: string) {
    for (const dy of [1, d - 3]) for (const dx of [1, w - 3]) box(x + dx, y + dy, 2, 2, 0, height - 2, leg);
    box(x, y, w, d, height - 2, 2, surface, trim);
  }
  return { box, front, deck, table };
}

/** Preserve the detailed face of a standing cabinet on its turned front. */
export function standingFurniture(g: CanvasRenderingContext2D, anchor: FloorPoint, x: number, y: number, w: number, d: number, h: number,
  color: string, paint: (g: CanvasRenderingContext2D) => void) {
  const model = furniture(g, anchor);
  model.box(x, y - d, w, d, 0, h, color);
  model.front(x, y, h, g => {
    g.translate(-x, h - y);
    paint(g);
  });
}

/** Contact shade and a cast shadow drawn onto the projected floor plane. */
export function groundShade(g: CanvasRenderingContext2D, x: number, y: number, w: number, d: number, alpha = 1) {
  if (alpha <= 0) return;
  g.save();
  g.fillStyle = C.ink;
  g.globalAlpha *= 0.17 * alpha;
  g.beginPath();
  g.ellipse(x + 3, y + 4, w / 2 + 2, d / 2 + 2, 0, 0, Math.PI * 2);
  g.fill();
  g.globalAlpha *= 1.75;
  g.beginPath();
  g.ellipse(x, y, w / 2, d / 2, 0, 0, Math.PI * 2);
  g.fill();
  g.restore();
}
