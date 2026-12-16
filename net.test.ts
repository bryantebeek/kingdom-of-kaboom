import { expect, test } from 'bun:test';
import { Game } from './game';
import { Room, Motion, broadcast, expand } from './net';

const wire = packet => JSON.parse(JSON.stringify(packet));

test('six players see the same room through movement, explosions, round changes and reconnects', () => {
  const game = new Game();
  game.host = 'host';
  game.gather();
  game.join('host', 'Host');
  const guests = Array.from({ length: 5 }, (_, i) => {
    game.receive('guest' + i, { t: 'join', name: 'Guest ' + i });
    return {
      heard: 0, metadata: { delta: 2 }, dataChannel: { bufferedAmount: 0 },
      state: null, bytes: 0,
      send(packet) {
        this.bytes += JSON.stringify(packet).length;
        this.state = expand(this.state, wire(packet));
      },
    };
  });
  let previous, fullBytes = 0;
  const send = () => {
    const s = game.snapshot();
    broadcast(guests, previous, s, 0);
    for (const guest of guests) expect(guest.state).toEqual(s);
    previous = s;
    fullBytes += JSON.stringify(s).length;
  };
  send();
  game.begin();
  send();
  for (const p of game.players.values()) {
    game.input(p.id, { t: 'dir', d: p.x > 7 ? 'left' : 'right', seq: 1 });
    game.input(p.id, { t: 'bomb' });
  }
  for (let i = 0; i < 180; i++) {
    if (i === 4) for (const p of game.players.values()) game.input(p.id, { t: 'dir', d: null, seq: 2 });
    game.tick(1 / 30);
    send();
  }
  expect(game.round).toBe(2);
  expect(guests[0].bytes).toBeLessThan(fullBytes / 4);
  game.leave('guest1');
  game.receive('new', { t: 'join', name: 'New' });
  send();
});

test('one stalled channel skips stale positions, catches up and still gets events exactly once', () => {
  const game = new Game();
  game.join('a', 'A');
  const packets = [];
  const c = { heard: 0, metadata: { delta: 2 }, dataChannel: { bufferedAmount: 0 }, send: s => packets.push(wire(s)) };
  let prev;
  const send = () => {
    const s = game.snapshot();
    broadcast([c], prev, s, 0);
    prev = s;
  };
  send();
  c.dataChannel.bufferedAmount = 10000;
  game.input('a', { t: 'dir', d: 'right' });
  game.tick(1 / 30);
  send();
  expect(packets).toHaveLength(1);
  game.input('a', { t: 'chat', text: 'Here!' });
  send();
  expect(packets[1]).toEqual(prev);
  expect(packets[1].ev).toHaveLength(1);
  send();
  c.dataChannel.bufferedAmount = 0;
  send();
  expect(packets[2]).toEqual(prev);
  expect(packets[2].ev).toEqual([]);
});

test('the host measures a separate round trip per guest and ignores stale or duplicate replies', () => {
  const game = new Game(), room = new Room(game);
  game.gather();
  for (const id of ['a', 'b']) room.receive(id, { t: 'join', name: id });
  const first = room.snapshot(0);
  const pong = { t: 'pong', probe: first.probe };
  room.receive('a', pong, 40);
  room.receive('a', pong, 80);
  room.receive('b', pong, 120);
  const s = room.snapshot(500);
  expect(s.probe).toBeUndefined();
  expect(s.players.map(p => p.ping)).toEqual([40, 120]);
  const next = room.snapshot(1000);
  room.receive('a', pong, 1010);
  room.receive('b', { t: 'pong', probe: next.probe }, 1080);
  expect(room.snapshot(1200).players.map(p => p.ping)).toEqual([40, 110]);
});

test('local input moves before the round trip, survives older snapshots and reconciles on acknowledgement', () => {
  const game = new Game(), motion = new Motion();
  game.join('a', 'A');
  game.clear();
  game.players.get('a').ping = 100;
  const sync = now => {
    const s = game.snapshot();
    motion.sync(s, 'a', now);
    return s.players[0];
  };
  const initial = sync(0);
  const right = motion.direction('right', 10);
  expect(motion.pose(initial, 30).x).toBeCloseTo(1.1);
  expect(initial.x).toBe(1);
  expect(motion.pose(sync(70), 90).x).toBeCloseTo(1.4);
  const left = motion.direction('left', 90);
  game.receive('a', right);
  game.tick(1 / 30);
  const moving = sync(120);
  expect(motion.pose(moving, 130).x).toBeCloseTo(1.23, 2);
  game.receive('a', left);
  game.tick(1 / 30);
  expect(motion.pose(sync(200), 220).x).toBe(1);
});

test('prediction respects walls, bombs, occupied tiles and stops on a new round or death', () => {
  const game = new Game(), motion = new Motion();
  game.join('a', 'A');
  game.join('b', 'B');
  game.clear();
  const sync = () => {
    const s = game.snapshot();
    motion.sync(s, 'a', 0);
    return s.players[0];
  };
  sync();
  motion.direction('right', 0);
  game.grid[game.idx(2, 1)] = '+';
  expect(motion.pose(sync(), 40).x).toBe(1);
  game.grid[game.idx(2, 1)] = '.';
  game.bombs.push({ id: 1, x: 2, y: 1, t: 1 });
  expect(motion.pose(sync(), 40).x).toBe(1);
  game.bombs = [];
  Object.assign(game.players.get('b'), { x: 2, y: 1 });
  expect(motion.pose(sync(), 40).x).toBe(1);
  game.reset();
  expect(motion.pose(sync(), 40).x).toBe(1);
  motion.direction('right', 0);
  game.players.get('a').alive = false;
  expect(motion.pose(sync(), 40).x).toBe(1);
});

test('a late host catches up on the same clock, publishes events once and caps long pauses', () => {
  const game = new Game(), room = new Room(game, 0);
  game.join('a', 'A');
  game.input('a', { t: 'bomb' });
  expect(room.advance(20)).toBeUndefined();
  const s = room.advance(105);
  expect(game.now).toBeCloseTo(0.1);
  expect(s.bombs[0].t).toBe(2.4);
  expect(s.ev.map(e => e.e)).toEqual(['place']);
  expect(room.advance(130)).toBeUndefined();
  expect(room.advance(135).ev).toEqual([]);
  room.advance(6000);
  expect(game.now).toBeCloseTo(8 / 30);
  expect(room.advance(6001)).toBeUndefined();
  room.advance(6034);
  expect(game.now).toBeCloseTo(9 / 30);
});

test('a short tap survives delivery in one tick, respects collisions and never repeats', () => {
  const game = new Game();
  game.join('a', 'A');
  game.clear();
  const tap = d => {
    game.receive('a', { t: 'dir', d });
    game.receive('a', { t: 'dir', d: null });
    for (let i = 0; i < 15; i++) game.tick(1 / 30);
    const { x, y, m, dir } = game.players.get('a');
    return [x, y, m, dir];
  };
  expect(tap('up')).toEqual([1, 1, null, null]);
  expect(tap('right')).toEqual([2, 1, null, null]);
});

test('a placement preview survives older snapshots and becomes one confirmed bomb', () => {
  const game = new Game(), motion = new Motion();
  game.join('a', 'A');
  motion.sync(game.snapshot(), 'a', 0);
  const input = motion.place(10);
  motion.place(15); // same tile
  expect(motion.visibleBombs()).toHaveLength(1);
  expect(game.bombs).toHaveLength(0);
  motion.sync(game.snapshot(), 'a', 30);
  expect(motion.visibleBombs()).toHaveLength(1);
  game.receive('a', input);
  game.tick(1 / 30);
  const s = game.snapshot();
  motion.sync(wire(s), 'a', 90);
  expect(motion.visibleBombs()).toEqual(s.bombs);
  expect(s.ev.map(e => e.e)).toEqual(['place']);
  game.players.get('a').x = 2;
  motion.sync(game.snapshot(), 'a', 120);
  motion.place(130); // capacity used on a different tile
  expect(motion.visibleBombs()).toEqual(s.bombs);
});

test('a rejected placement clears on acknowledgement even without a placement event', () => {
  const game = new Game(), motion = new Motion();
  game.join('a', 'A');
  motion.sync(game.snapshot(), 'a', 0);
  const input = motion.place(10);
  expect(motion.visibleBombs()).toHaveLength(1);
  game.bombs.push({ id: 1, x: 2, y: 1, owner: 'a', t: 1, range: 1 });
  game.receive('a', input);
  const s = game.snapshot();
  expect(s.ev).toEqual([]);
  motion.sync(s, 'a', 120);
  expect(motion.visibleBombs()).toEqual(s.bombs);
});

test('a network correction is continuous but a local reversal takes effect on the next frame', () => {
  const game = new Game(), motion = new Motion();
  game.join('a', 'A');
  game.clear();
  const initial = game.snapshot();
  motion.sync(initial, 'a', 0);
  game.input('a', motion.direction('right', 10));
  game.tick(1 / 30);
  const next = game.snapshot();
  const before = motion.render(initial.players[0], 60);
  motion.sync(next, 'a', 60);
  const p = next.players[0];
  expect(motion.render(p, 60).x).toBeCloseTo(before.x);
  motion.direction('left', 60);
  expect(motion.render(p, 76).x).toBeLessThan(before.x);
  expect(p.x).toBeCloseTo(1 + 1 / 6);
});

test('late releases can only stop just behind the player on an open tile', () => {
  const game = new Game();
  game.join('a', 'A');
  game.clear();
  const p = game.players.get('a');
  const release = (x, stop) => {
    Object.assign(p, { x, y: 1, m: 'left', dir: 'left' });
    game.receive('a', { t: 'dir', d: null, stop: game.idx(stop, 1) });
    return p.x;
  };
  expect(release(6.833, 7)).toBe(7);
  expect(p.m).toBeNull();
  expect(release(6.7, 7)).toBe(6.7); // too late
  expect(release(7.167, 7)).toBe(7.167); // still approaching
  expect(release(6.833, 9)).toBe(6.833); // can't choose another tile
  game.bombs.push({ id: 1, x: 7, y: 1, t: 1 });
  expect(release(6.833, 7)).toBe(6.833);
});

test('release uses the visible center even if the latest host update has gone past it', () => {
  const game = new Game(), motion = new Motion();
  game.join('a', 'A');
  game.clear();
  const p = game.players.get('a');
  Object.assign(p, { x: 7.3, y: 1, m: 'left', dir: 'left' });
  motion.sync(game.snapshot(), 'a', 0);
  p.x = 6.833;
  motion.sync(game.snapshot(), 'a', 40);
  const release = motion.direction(null, 41);
  game.receive('a', release);
  game.tick(1 / 30);
  expect(p.x).toBe(7);
});

test('releasing just past a center settles there without snapping or cancelling a short tap', () => {
  const game = new Game(), motion = new Motion();
  game.join('a', 'A');
  game.clear();
  const p = game.players.get('a');
  motion.sync(game.snapshot(), 'a', 0);
  game.input('a', motion.direction('right', 0));
  game.tick(0.02);
  game.input('a', motion.direction(null, 20));
  const tick = i => {
    game.tick(1 / 30);
    motion.sync(game.snapshot(), 'a', 20 + i * 1000 / 30);
  };
  for (let i = 1; i <= 8; i++) tick(i);
  expect(p.x).toBe(2);

  game.input('a', motion.direction('right', 20 + 8 * 1000 / 30));
  for (let i = 9; i <= 15; i++) tick(i);
  const x = motion.render(motion.me, 520).x;
  expect(x).toBeGreaterThan(3);
  game.input('a', motion.direction(null, 520));
  expect(motion.render(motion.me, 520).x).toBeCloseTo(x);
  expect(motion.render(motion.me, 536).x).toBeLessThan(x);
  tick(16);
  expect([p.x, p.m]).toEqual([3, null]);
});

test('fast turns use the visible intersection even when the host is a tick out of phase', () => {
  for (const [visible, expected] of [[4.15, 4], [4.45, 5]]) {
    const game = new Game(), motion = new Motion();
    game.join('a', 'A');
    game.clear();
    const p = game.players.get('a');
    Object.assign(p, { x: visible, y: 1, dir: 'right', m: 'right', delay: 0.1 });
    motion.sync(game.snapshot(), 'a', 0);
    const turn = motion.direction('down', 0);
    const frame = motion.render(motion.me, 10);
    // Ten milliseconds of running covers 0.1 tiles. Allow a small correction.
    expect(Math.hypot(frame.x - visible, frame.y - 1)).toBeLessThan(0.12);
    p.x = 4 + 1 / 3;
    game.input('a', turn);
    game.tick(0.1);
    expect(p.x).toBe(expected);
    expect(p.y).toBeGreaterThan(1);
    expect(motion.pose(motion.me, 100).x).toBe(expected);
  }
});

test('holding forward takes the first open turn on both host and client, releasing forward stops at the wall', () => {
  for (const hold of [true, false]) {
    const game = new Game(), motion = new Motion();
    game.join('a', 'A');
    game.clear();
    game.grid[game.idx(1, 2)] = '#';
    game.grid[game.idx(2, 2)] = '+';
    const p = game.players.get('a');
    p.delay = 0.1;
    motion.sync(game.snapshot(), 'a', 0);
    game.input('a', motion.direction('right', 0));
    game.tick(0.06);
    game.input('a', motion.direction('down', 60, 'right'));
    if (!hold) game.input('a', motion.direction('down', 70));
    game.tick(0.04);
    motion.sync(wire(game.snapshot()), 'a', 100);
    const predicted = motion.pose(motion.me, 250);
    game.tick(0.15);
    expect(p.x).toBe(hold ? 3 : 2);
    expect(p.y).toBeCloseTo(hold ? 1.5 : 1);
    expect(predicted.x).toBeCloseTo(p.x);
    expect(predicted.y).toBeCloseTo(p.y);
  }
});
