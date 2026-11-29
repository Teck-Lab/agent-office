import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'office-room-'));
const file = join(dir, 'test.mjs');
after(() => rmSync(dir, { recursive: true, force: true }));
await build({ stdin: { contents: 'export {build as buildRoom,officeFixtures,plan,tvScreen} from "./web/scene/room.ts";export {drawWhiteboard} from "./web/scene/whiteboard.ts";', resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', outfile: file, logLevel: 'error', loader: { '.svg': 'text' } });
const { buildRoom, officeFixtures, plan, drawWhiteboard, tvScreen } = await import(pathToFileURL(file));

test('the office room occupies the main floor without a meeting bay', () => {
  for (const width of [240, 330, 1000]) {
    const main = { x: 0, y: 0, w: width, h: 198 };
    const room = plan(main, null, main);
    assert.deepEqual(room.room, main);
    assert.deepEqual(room.main, main);
    assert.equal('meeting' in room, false);
    assert.ok(room.windows.every(w => w.x >= main.x && w.x + w.w <= main.x + main.w));
  }
});

test('office windows leave room for a deeper outside view',()=>{
  const main={x:0,y:0,w:1000,h:198},room=plan(main,null,main);
  assert.ok(room.windows.length>0);
  assert.ok(room.windows.every(w=>w.y===12&&w.h===52));
});

test('the angled backdrop omits the standing server rack and its fixture draws the full height', () => {
  const old = globalThis.document, rects = [], faces = [], panes = [], noop = () => {};
  const g = {
    save: noop, restore: noop, translate: noop, beginPath: noop, rect: noop, clip: noop, drawImage: noop,
    fillRect: (...args) => rects.push(args), moveTo: noop, lineTo: noop, closePath: noop, transform: noop, fill: () => faces.push(1),
    clearRect: (...args) => panes.push(args),
  };
  globalThis.document = { createElement: () => ({ width: 1, height: 1, getContext: () => g }) };
  try {
    const main = { x: 0, y: 0, w: 366, h: 198 };
    const room = plan(main, null, main);
    const rackPainted = () => rects.some(([x, y, w, h]) => x === room.rack.x && y === room.rack.y - 52 && w === 20 && h === 52);
    buildRoom(room, { x: 0, y: 0 }, main);
    assert.ok(rackPainted());
    rects.length = 0;
    panes.length = 0;
    buildRoom(room, { x: 0, y: 0 }, main, false, 'original', 'standard', true);
    assert.equal(rackPainted(), false);
    assert.ok(room.windows.length > 0);
    assert.deepEqual(panes, room.windows.map(({ x, y, w, h }) => [x, y, w, h]));
    const rack = officeFixtures(room, 'standard').find(fixture => fixture.anchor.x === room.rack.x + 10);
    assert.equal(rack.anchor.y, room.rack.y);
    rack.draw(g, true);
    assert.ok(rackPainted());
    assert.equal(faces.length, 3, 'the rack has a top, side, and turned front');
  } finally {
    globalThis.document = old;
  }
});

test('native TV plan fits its frame and announcements retain the screen', () => {
  const old = globalThis.document, rects = [], images = [], logos = [];
  const noop = () => {}, atlasContext = { fillRect: noop, drawImage: noop };
  globalThis.document = { createElement: () => ({ width: 1, height: 1, getContext: () => atlasContext }) };
  const g = { save: noop, restore: noop, beginPath: noop, rect: noop, clip: noop,
    fillRect: (x,y,w,h) => rects.push({x,y,w,h}),
    drawImage: (...a) => { if (a.length === 9) images.push({x:a[5],y:a[6],w:a[7],h:a[8]}); else if (a.length === 3) logos.push(a); } };
  const summary = { title: 'A very long native goal that must fit the screen', current: 'A long current task with blockers', completed: 12, total: 60, blocked: 4, state: 'active' };
  try {
    for (const [w,h] of [[100,40],[132,44]]) {
      const tv = {x:30,y:10,w,h}; rects.length=0; images.length=0;
      drawWhiteboard(g,tv,summary,{workers:123,tools:999999});
      assert.ok(images.length>0);
      assert.ok([...rects,...images].every(r=>r.x>=tv.x&&r.y>=tv.y&&r.x+r.w<=tv.x+tv.w&&r.y+r.h<=tv.y+tv.h));
      const b={workers:2,tools:40,flips:0,byAgent:{omp:2},spark:[],waiting:0,live:true,shouts:[]};
      rects.length=0;images.length=0;tvScreen(g,tv,10000,b,summary);const planPixels=images.length;
      b.shouts=[{agent:'omp',text:'Verified handoff',t0:10000}];rects.length=0;images.length=0;tvScreen(g,tv,10100,b,summary);
      assert.ok(rects.filter(r=>r.x===tv.x&&r.y===tv.y&&r.w===tv.w&&r.h===tv.h).length>=2);
      assert.ok(images.length>planPixels);
      b.shouts=[];b.byAgent={};logos.length=0;tvScreen(g,tv,10000,b,null);
      assert.equal(logos.length,4,'idle TV includes OMP and the three existing logo counts');
      b.byAgent={omp:2};logos.length=0;tvScreen(g,tv,10000,b,null);
      assert.equal(logos.length,1,'active OMP count uses its own logo');
    }
  } finally { globalThis.document=old; }
});
