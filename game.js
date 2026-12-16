export const W = 15, H = 13;
const SPAWNS = [[1, 1], [13, 11], [13, 1], [1, 11], [7, 1], [7, 11], [1, 5], [13, 5]];
export const HEROES = 9; // character models the client has (index into its CLASSES)
const COLORS = ['#e74c3c', '#3498db', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22', '#1abc9c', '#ecf0f1'];
export const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
const OPPOSITE = { up: 'down', down: 'up', left: 'right', right: 'left' };
export const TICK = 1 / 30; // seconds
export const GRACE = 0.25; // tiles past a center where a turn or release still counts
// Cover one tick even at top speed (snapshots round to .001 tiles).
// Remote prediction can be another half tick out of phase with the host.
function grace(p) {
  const phase = Math.min(TICK, (p.ping ?? 0) / 1000) / 2;
  return Math.max(GRACE + phase / p.delay, TICK / p.delay + 0.0005);
}
const FUSE = 2.5;
const FLAME = 0.3; // seconds a blast stays deadly
const DROP = 0.5; // chance a crate leaves a potion behind
export const PODIUM = [[7, 6], [6, 6], [8, 6]]; // 1st, 2nd, 3rd: mid-arena, silver on the left as the camera sees it
const LINEUP = 1.4; // tiles between heroes standing in the lobby
const CHAT_GAP = 0.5; // seconds a player must wait between chat lines

// Player: { id, name, color, x, y, alive, maxBombs, range, delay, dir, alt, m, score }
// x/y are floats: players glide between tile centers, `m` is the current glide direction.

export class Game {
  grid = []; // '#' wall, '+' breakable, '.' empty
  players = new Map();
  bombs = [];
  flames = [];
  items = new Map(); // tile -> 'b' +bomb, 'r' +range, 's' +speed
  known = new Map(); // player key -> score: someone who leaves and comes back keeps theirs
  roundSize = 0;
  firstTo = 0; // tourney: first to this many round wins takes the podium (0 = endless rounds)
  podium = null; // ids of the top 3 while the tourney's podium is up
  lobby = false; // war party muster: heroes line up and pick their look until the host starts
  party = false; // a war party returns to the lobby after each tourney
  host = null; // player id of whoever runs the game (only shown to clients)
  now = 0; // seconds of game time, for chat rate limits
  round = 0;
  ev = []; // one-shot events for client effects, drained by snapshot()
  overT = 0;
  msg = '';
  bombId = 0;
  rand = Math.random;

  idx(x, y) { return y * W + x; }
  bombAt(x, y) { return this.bombs.find(b => b.x === x && b.y === y); }
  // A living player takes up its tile, or both ends of the step it's gliding along.
  holds(q, x, y) {
    if (!q.m) return Math.round(q.x) === x && Math.round(q.y) === y;
    const [dx, dy] = DIRS[q.m];
    const bx = dx > 0 ? Math.floor(q.x) : dx < 0 ? Math.ceil(q.x) : q.x, by = dy > 0 ? Math.floor(q.y) : dy < 0 ? Math.ceil(q.y) : q.y;
    return (bx === x && by === y) || (bx + dx === x && by + dy === y);
  }
  free(x, y, self) {
    return this.grid[this.idx(x, y)] === '.' && !this.bombAt(x, y)
      && ![...this.players.values()].some(q => q.id !== self?.id && q.alive && this.holds(q, x, y));
  }

  // A fresh wall layout per round: walls scattered at random (20-30% of tiles), no symmetry.
  // Spawns stay open and every open tile stays reachable (retried until it is).
  makeWalls() {
    for (;;) {
      const density = 0.2 + this.rand() * 0.1;
      const g = Array.from({ length: W * H }, (_, k) => {
        const x = k % W, y = (k - x) / W;
        return x === 0 || y === 0 || x === W - 1 || y === H - 1 || this.rand() < density ? '#' : '.';
      });
      const clear = (x, y) => { if (x > 0 && y > 0 && x < W - 1 && y < H - 1) g[this.idx(x, y)] = '.'; };
      for (const [sx, sy] of SPAWNS) for (let d = -2; d <= 2; d++) { clear(sx + d, sy); clear(sx, sy + d); } // room to dodge the first bomb
      const open = g.filter(c => c === '.').length, seen = new Set([this.idx(...SPAWNS[0])]), queue = [...seen];
      for (let k; (k = queue.shift()) !== undefined;) for (const n of [k - 1, k + 1, k - W, k + W])
        if (g[n] === '.' && !seen.has(n)) { seen.add(n); queue.push(n); }
      if (seen.size === open) return g;
    }
  }

  resetScores(announce = false) { // everyone, even those away, back to 0
    for (const p of this.players.values()) p.score = 0;
    for (const k of this.known.keys()) this.known.set(k, 0);
    if (announce) this.ev.push({ e: 'reset' });
  }

  // An empty arena: walls only on the border, nothing to blow up.
  clear() {
    this.grid = Array.from({ length: W * H }, (_, k) => (k % W === 0 || k % W === W - 1 || k < W || k >= W * (H - 1) ? '#' : '.'));
    this.bombs = []; this.flames = []; this.items.clear();
  }

  // Back to the lobby: clear the arena and line everyone up to pick heroes until the host starts.
  gather() {
    this.lobby = true; this.party = true; this.podium = null; this.overT = 0; this.msg = '';
    this.clear();
    this.line();
  }

  line() {
    const ps = [...this.players.values()], n = Math.min(ps.length, SPAWNS.length);
    ps.forEach((p, i) => Object.assign(p, { alive: i < n, m: null, x: (W - 1) / 2 + (i - (n - 1) / 2) * LINEUP, y: PODIUM[0][1] }));
  }

  begin() {
    this.lobby = false;
    this.resetScores();
    this.round = 0;
    this.reset();
  }

  reset() {
    if (this.podium) { // the podium came down: a fresh tourney, or back to the lobby for a war party
      this.resetScores();
      this.podium = null;
      if (this.party) return this.gather();
    }
    this.grid = this.makeWalls().map(c => (c === '.' && this.rand() < 0.5 ? '+' : c));
    this.bombs = []; this.flames = []; this.items.clear(); this.overT = 0; this.msg = ''; this.round++; this.spawnT = 2; this.spawns = 0;
    [...this.players.values()].forEach((p, i) => {
      Object.assign(p, { alive: i < SPAWNS.length, maxBombs: 1, range: 1, delay: 0.2, m: null, tap: null });
      if (!p.alive) return; // ponytail: >8 players spectate, add spawns if the team grows
      [p.x, p.y] = SPAWNS[i];
      for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const k = this.idx(p.x + dx, p.y + dy);
        if (this.grid[k] === '+') this.grid[k] = '.';
      }
    });
    this.roundSize = [...this.players.values()].filter(p => p.alive).length;
  }

  // The hero someone asked for if nobody else wears it, otherwise a random free one:
  // nobody looks alike until all heroes are taken.
  pickLook(want, self) {
    const worn = new Set([...this.players.values()].filter(p => p !== self).map(p => p.look));
    if (Number.isInteger(want) && want >= 0 && want < HEROES && !worn.has(want)) return want;
    const looks = [...Array(HEROES).keys()].filter(i => !worn.has(i));
    return looks[Math.floor(this.rand() * looks.length)] ?? Math.floor(this.rand() * HEROES);
  }

  // `key` stays the same when a player reconnects (a new connection id doesn't make a new person).
  join(id, name, key = id, look) {
    if (!this.known.has(key)) this.resetScores(); // a newcomer: everyone starts over on equal terms
    const used = new Set([...this.players.values()].map(p => p.color));
    this.players.set(id, {
      id, key, name, color: COLORS.find(c => !used.has(c)) ?? '#888', look: this.pickLook(look),
      x: 0, y: 0, alive: false, said: -Infinity,
      maxBombs: 1, range: 1, delay: 0.2, dir: null, m: null, score: this.known.get(key) ?? 0,
    });
    this.known.set(key, this.players.get(id).score);
    // in the lobby: fall in line; nobody to fight yet: start fresh; otherwise wait for next round
    if (this.lobby) this.line();
    else if ([...this.players.values()].filter(p => p.alive).length <= 1) this.reset();
  }

  leave(id) {
    const p = this.players.get(id);
    if (!p) return;
    this.known.set(p.key, p.score);
    this.ev.push({ e: 'leave', n: p.name, c: p.color });
    this.players.delete(id);
    if (this.lobby) this.line(); // close the gap
  }

  // One message from a remote player (Bun server or browser host): join once, then inputs.
  receive(id, m) {
    if (m?.t !== 'join' || this.players.has(id)) return m && this.input(id, m);
    this.join(id, String(m.name || 'anon').trim().slice(0, 16) || 'anon', m.key ? String(m.key).slice(0, 64) : id, m.look);
    const p = this.players.get(id);
    this.ev.push({ e: 'join', n: p.name, c: p.color });
  }

  input(id, m) {
    const p = this.players.get(id);
    if (!p) return;
    if ((m.t === 'dir' || m.t === 'bomb') && Number.isSafeInteger(m.seq)) p.ack = m.seq;
    if (m.t === 'dir') this.steer(p, m);
    if (m.t === 'look' && this.lobby) p.look = this.pickLook(m.look, p);
    if (m.t === 'chat') this.chat(p, m.text);
    if (m.t === 'bomb' && p.alive && !this.overT && !this.lobby) {
      const b = this.placement(p);
      if (!b) return;
      this.bombs.push({ ...b, id: ++this.bombId });
      this.ev.push({ e: 'place', x: b.x, y: b.y });
    }
  }

  steer(p, input) {
    const releasing = p.dir && input.d === null;
    p.dir = Object.hasOwn(DIRS, input.d) ? input.d : null;
    p.alt = p.dir && Object.hasOwn(DIRS, input.alt) && input.alt !== OPPOSITE[p.dir] ? input.alt : null;
    if (!p.alive || this.lobby || this.overT) return;
    if (!p.m) {
      // Press and release can arrive in the same tick. Preserve one step from rest.
      if (p.dir) p.tap = p.dir;
      return;
    }

    // Only correct to the center just behind us, never ahead or across a blocker.
    const x = Math.round(p.x), y = Math.round(p.y), [dx, dy] = DIRS[p.m];
    const past = (p.x - x) * dx + (p.y - y) * dy;
    if (past <= 0 || past >= grace(p)) return;
    if (releasing) {
      if (input.stop !== this.idx(x, y) || !this.free(x, y, p)) return;
    } else {
      if (!p.dir || p.dir === p.m || p.dir === OPPOSITE[p.m]) return;
      if (input.turn != null && input.turn !== this.idx(x, y)) return;
      if (!this.free(x + DIRS[p.dir][0], y + DIRS[p.dir][1], p)) return;
    }
    p.x = x; p.y = y; p.m = null; p.tap = p.dir;
  }

  placement(p, bombs = this.bombs) {
    const x = Math.round(p.x), y = Math.round(p.y);
    if (bombs.some(b => b.x === x && b.y === y) || bombs.filter(b => b.owner === p.id).length >= p.maxBombs) return;
    return { x, y, owner: p.id, t: FUSE, range: p.range };
  }

  chat(p, raw) {
    const text = String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim().slice(0, 120);
    if (!text || this.now - p.said < CHAT_GAP) return;
    p.said = this.now;
    this.ev.push({ e: 'chat', id: p.id, n: p.name, c: p.color, text });
  }

  explode(b) {
    this.bombs.splice(this.bombs.indexOf(b), 1);
    this.flames.push({ x: b.x, y: b.y, t: FLAME, owner: b.owner });
    this.ev.push({ e: 'boom', x: b.x, y: b.y });
    for (const [dx, dy] of Object.values(DIRS)) for (let i = 1; i <= b.range; i++) {
      const x = b.x + dx * i, y = b.y + dy * i, k = this.idx(x, y);
      if (this.grid[k] === '#') break;
      this.flames.push({ x, y, t: FLAME, owner: b.owner });
      if (this.grid[k] === '+') {
        this.grid[k] = '.';
        this.ev.push({ e: 'block', x, y });
        if (this.rand() < DROP) this.items.set(k, 'brs'[Math.floor(this.rand() * 3)]);
        break;
      }
      this.items.delete(k);
      const other = this.bombAt(x, y);
      if (other) other.t = 0;
    }
  }

  // Glide toward tile centers. Turns happen at centers (with a little grace just past one),
  // reversing is instant, and letting go finishes the step to the next center.
  move(p, dt) {
    let budget = dt / p.delay;
    while (budget > 1e-9) {
      if (p.m && p.dir === OPPOSITE[p.m]) p.m = p.dir;
      const cx = Math.round(p.x), cy = Math.round(p.y);
      const atCenter = Math.abs(p.x - cx) + Math.abs(p.y - cy) < 1e-6;
      if (atCenter) {
        p.x = cx; p.y = cy;
        // While two directions are held, run along the wall until the turn opens.
        const open = dir => dir && this.free(cx + DIRS[dir][0], cy + DIRS[dir][1], p);
        const dir = p.dir ?? p.tap;
        p.tap = null;
        p.m = open(dir) ? dir : open(p.alt) ? p.alt : null;
      }
      if (!p.m) return;
      const [dx, dy] = DIRS[p.m];
      const dist = atCenter ? 1 : dx > 0 ? Math.ceil(p.x) - p.x : dx < 0 ? p.x - Math.floor(p.x) : dy > 0 ? Math.ceil(p.y) - p.y : p.y - Math.floor(p.y);
      if (!dist) return; // a partial network position off the movement axis cannot advance
      const step = Math.min(dist, budget);
      p.x += dx * step; p.y += dy * step;
      budget -= step;
    }
  }

  tick(dt) {
    this.now += dt;
    if (!this.players.size || this.lobby) return;
    if (this.overT > 0) { if ((this.overT -= dt) <= 0) this.reset(); return; }

    for (const p of this.players.values()) {
      if (!p.alive) continue;
      this.move(p, dt);
      const x = Math.round(p.x), y = Math.round(p.y), k = this.idx(x, y), it = this.items.get(k);
      if (!it) continue;
      this.items.delete(k);
      this.ev.push({ e: 'pickup', x, y, k: it });
      if (it === 'b') p.maxBombs++;
      else if (it === 'r') p.range++;
      else p.delay = Math.max(0.1, p.delay - 0.025);
    }

    for (const b of this.bombs) b.t -= dt;
    for (let b; (b = this.bombs.find(b => b.t <= 0));) this.explode(b);
    for (const f of this.flames) f.t -= dt;
    this.flames = this.flames.filter(f => f.t > 0);

    const hot = new Map(this.flames.map(f => [this.idx(f.x, f.y), f.owner]));
    for (const p of this.players.values()) {
      const owner = hot.get(this.idx(Math.round(p.x), Math.round(p.y)));
      if (!p.alive || owner === undefined) continue;
      p.alive = false;
      p.m = null; // the dead don't glide
      const k = this.players.get(owner);
      this.ev.push({ e: 'kill', v: p.name, vc: p.color, k: k?.name ?? '???', kc: k?.color ?? '#888', self: owner === p.id });
    }

    // Once the crates are gone nothing drops anymore, so potions appear on open floor, faster and
    // faster: everyone keeps growing until the blasts are too big to dodge and someone wins.
    if (!this.grid.includes('+') && (this.spawnT -= dt) <= 0) {
      this.spawnT = Math.max(1, 3 * 0.85 ** ++this.spawns);
      const hot = new Set(this.flames.map(f => this.idx(f.x, f.y)));
      const open = this.grid.flatMap((_, k) => this.free(k % W, Math.floor(k / W)) && !this.items.has(k) && !hot.has(k) ? [k] : []);
      if (open.length) this.items.set(open[Math.floor(this.rand() * open.length)], 'brs'[Math.floor(this.rand() * 3)]);
    }

    const alive = [...this.players.values()].filter(p => p.alive);
    if (this.roundSize >= 2 ? alive.length <= 1 : alive.length === 0) {
      if (alive[0]) { alive[0].score++; this.msg = `${alive[0].name} wins!`; }
      else this.msg = this.roundSize >= 2 ? 'Draw!' : 'Game over';
      this.overT = 3;
      if (this.firstTo && alive[0]?.score >= this.firstTo) this.crown(alive[0]);
    }
  }

  // Tourney over: clear the arena and stand the top 3 on the podium tiles until the next tourney.
  crown(champ) {
    const top = [...this.players.values()].sort((a, b) => b.score - a.score).slice(0, PODIUM.length);
    this.clear();
    for (const p of this.players.values()) Object.assign(p, { alive: false, m: null });
    top.forEach((p, i) => { [p.x, p.y] = PODIUM[i]; p.alive = true; });
    this.podium = top.map(p => p.id);
    this.msg = `${champ.name} is champion!`;
    this.overT = 10;
  }

  // Tiles a bomb's flames will reach (stops at walls, includes the first crate).
  blast(b) {
    const out = [this.idx(b.x, b.y)];
    for (const [dx, dy] of Object.values(DIRS)) for (let i = 1; i <= b.range; i++) {
      const k = this.idx(b.x + dx * i, b.y + dy * i), c = this.grid[k];
      if (c === '#') break;
      out.push(k);
      if (c === '+') break;
    }
    return out;
  }

  // Seconds until each threatened tile is on fire (chain reactions included; burning now = 0).
  danger(extra = []) {
    const bombs = [...this.bombs, ...extra].map(b => ({ ...b }));
    for (let changed = true; changed;) {
      changed = false;
      for (const a of bombs) for (const k of this.blast(a)) for (const b of bombs)
        if (this.idx(b.x, b.y) === k && b.t > a.t) { b.t = a.t; changed = true; }
    }
    const t = new Map();
    for (const b of bombs) for (const k of this.blast(b)) t.set(k, Math.min(t.get(k) ?? Infinity, b.t));
    for (const f of this.flames) t.set(this.idx(f.x, f.y), 0);
    return t;
  }

  snapshot() {
    const ev = this.ev;
    this.ev = [];
    return {
      round: this.round, ev, firstTo: this.firstTo, podium: this.podium, lobby: this.lobby, host: this.host,
      grid: this.grid.join(''),
      players: [...this.players.values()].map(({ id, name, color, look, x, y, alive, score, delay, maxBombs, range, m, dir, alt = null, ack = 0, ping = null }) =>
        ({ id, name, color, look, x: +x.toFixed(3), y: +y.toFixed(3), alive, score, delay, maxBombs, range, m, d: dir, alt, ack, ping })),
      bombs: this.bombs.map(({ id, owner, x, y, t }) => ({ id, owner, x, y, t: Math.round(t * 100) / 100 })),
      flames: this.flames.map(f => [f.x, f.y]),
      items: [...this.items],
      msg: this.overT > 0 ? this.msg : '',
    };
  }
}

// ---------- bots ----------
// Plays through game.input like a human. Every tick: flee if the tile is about to burn, otherwise
// grab nearby potions, walk to a spot where a bomb hits a crate or rival, and only drop it if an
// escape route exists. Plans from the tile center it's heading into, so turns land exactly there.
export function botThink(game, id) {
  const p = game.players.get(id);
  if (!p?.alive || game.overT || game.lobby) return;
  const [mx, my] = p.m ? DIRS[p.m] : [0, 0];
  // Plan from where a turn would actually happen: steer() snaps a turn back to the center we just
  // left within the grace window, otherwise it happens at the center we're heading into.
  const bx = mx > 0 ? Math.floor(p.x) : mx < 0 ? Math.ceil(p.x) : Math.round(p.x);
  const by = my > 0 ? Math.floor(p.y) : my < 0 ? Math.ceil(p.y) : Math.round(p.y);
  const back = Math.abs(p.x - bx) + Math.abs(p.y - by) < grace(p);
  const sx = back ? bx : mx > 0 ? Math.ceil(p.x) : mx < 0 ? Math.floor(p.x) : bx;
  const sy = back ? by : my > 0 ? Math.ceil(p.y) : my < 0 ? Math.floor(p.y) : by;
  const start = game.idx(sx, sy), speed = 1 / p.delay;
  const danger = game.danger();

  // BFS over walkable tiles; `ok(k, seconds)` decides whether a tile may be entered at that arrival time.
  const reach = ok => {
    const seen = new Map([[start, { d: 0, dir: null }]]), queue = [start];
    for (let k; (k = queue.shift()) !== undefined;) {
      const { d, dir } = seen.get(k), x = k % W, y = (k - x) / W;
      for (const [name, [dx, dy]] of Object.entries(DIRS)) {
        const n = game.idx(x + dx, y + dy);
        if (seen.has(n) || !game.free(x + dx, y + dy, p) || !ok(n, (d + 1) / speed)) continue; // walls, crates, bombs, other players
        seen.set(n, { d: d + 1, dir: dir ?? name });
        queue.push(n);
      }
    }
    return seen;
  };
  const passable = map => (k, t) => !map.has(k) || t < map.get(k) - 0.25; // cross before it burns
  const go = (dir, urgent) => {
    if (!urgent && !back && p.m && dir === OPPOSITE[p.m]) return; // finish the step before turning around: no dithering mid-tile
    if (p.dir !== dir) game.input(id, { t: 'dir', d: dir });
  };
  const nearest = (seen, want) => [...seen].sort((a, b) => a[1].d - b[1].d).find(([k]) => want(k)); // closest first, stops early

  const brain = p.bot ??= { calm: true, wait: 0 };
  const enemies = new Set([...game.players.values()].filter(o => o.alive && o !== p).map(o => game.idx(Math.round(o.x), Math.round(o.y))));
  const hits = k => {
    const b = { x: k % W, y: Math.floor(k / W), range: p.range };
    return game.blast(b).some(n => game.grid[n] === '+' || enemies.has(n));
  };
  const canEscape = k => {
    const bomb = { x: k % W, y: Math.floor(k / W), range: p.range, t: FUSE };
    const future = game.danger([bomb]), seen = reach(passable(future));
    return !!nearest(seen, n => !future.has(n) && seen.get(n).d / speed < 2);
  };

  const here = game.idx(Math.round(p.x), Math.round(p.y));
  const mine = game.bombs.filter(b => b.owner === id).length;
  // Bomb even while fleeing: with bombs to spare, laying another on the way out is how traps happen.
  if (here === start && mine < p.maxBombs && !game.bombAt(sx, sy) && hits(start) && canEscape(start)) {
    game.input(id, { t: 'bomb' });
    const now = game.danger(), safe = nearest(reach(passable(now)), k => !now.has(k));
    brain.calm = false; brain.wait = 0; // it's our own bomb: no reaction delay, run immediately
    return go(safe ? safe[1].dir : null, true);
  }

  if (danger.has(start)) { // run to the closest tile no blast will reach
    if (brain.calm) { brain.calm = false; brain.wait = 2 + Math.floor(Math.random() * 8); } // human-ish reaction time
    if (brain.wait-- > 0) return;
    const seen = reach(passable(danger));
    const safe = nearest(seen, k => !danger.has(k));
    return go(safe ? safe[1].dir : null, true);
  }
  brain.calm = true;

  const seen = reach(k => !danger.has(k)); // stroll only through tiles no bomb threatens
  const goal = nearest(seen, k => game.items.has(k) && seen.get(k).d <= 8)
    ?? nearest(seen, k => hits(k) && canEscape(k))
    ?? nearest(seen, k => [...enemies].some(e => Math.abs(e % W - k % W) + Math.abs(Math.floor(e / W) - Math.floor(k / W)) <= 2));
  go(goal && goal[0] !== start ? goal[1].dir : null);
}
