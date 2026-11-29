import { WALL_H, type Rect } from "./layout.ts";

// Rotate the floor around the vertical axis and compress its screen depth.
// Wall and sprite heights stay vertical.
const angle = Math.PI / 8;
export const ANGLE_COS = Math.cos(angle);
export const ANGLE_SIN = Math.sin(angle);
export const FLOOR_DEPTH_SCALE = 0.5;
export const FLOOR_THICKNESS = 14;
export const ANGLED_ACTOR_SCALE = 0.88;
export const ANGLED_CHAIR_SEAT_H = 8;
export const ANGLED_STOOL_SEAT_H = 7;

export function projectOffset(x: number, y: number, height = 0): [number, number] {
  return [x * ANGLE_COS + y * ANGLE_SIN, (y * ANGLE_COS - x * ANGLE_SIN) * FLOOR_DEPTH_SCALE - height];
}

export function projectFloor(x: number, y: number): [number, number] {
  return projectOffset(x, y - WALL_H);
}

export function unprojectFloor(x: number, y: number): [number, number] {
  const depth = y / FLOOR_DEPTH_SCALE;
  return [x * ANGLE_COS - depth * ANGLE_SIN, WALL_H + x * ANGLE_SIN + depth * ANGLE_COS];
}

export function projectWall(x: number, y: number): [number, number] {
  return [x * ANGLE_COS, -x * ANGLE_SIN * FLOOR_DEPTH_SCALE + (y - WALL_H)];
}

export function projectedRoom(room: Rect): Rect {
  const left = room.x - 3, right = room.x + room.w + 3;
  const floorEnd = room.y + room.h;
  const front = [projectFloor(left, floorEnd), projectFloor(right, floorEnd)];
  const corners = [projectWall(left, room.y - 4), projectWall(right, room.y - 4),
    projectFloor(left, WALL_H), projectFloor(right, WALL_H),
    ...front, ...front.map(([x, y]) => [x, y + FLOOR_THICKNESS])];
  const minX = Math.min(...corners.map(([x]) => x)), minY = Math.min(...corners.map(([, y]) => y));
  return { x: minX, y: minY, w: Math.max(...corners.map(([x]) => x)) - minX,
    h: Math.max(...corners.map(([, y]) => y)) - minY };
}
