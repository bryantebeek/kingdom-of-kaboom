import { Game, TICK, DIRS, GRACE, botThink } from './game.js';

const STEP = 1000 * TICK;

// The room and the optional WebSocket server measure round trips on their own clocks.
export class Room {
  constructor(game, now = performance.now()) {
    this.game = game;
    this.next = now + STEP;
  }

  // Keep the 30 Hz simulation on wall time when a frame runs long. Bound catch-up
  // to four steps so returning from a suspended tab doesn't fast-forward a round.
  advance(now, bots = []) {
    if (now < this.next) return;
    for (let n = 0; n < 4 && now >= this.next; n++) {
      for (const id of bots) botThink(this.game, id);
      this.game.tick(STEP / 1000);
      this.next += STEP;
    }
    if (this.next <= now) this.next = now + STEP;
    return this.snapshot(now); // one update with all intervening events
  }

  start(publish, bots) {
    let timer;
    const run = () => {
      const s = this.advance(performance.now(), bots);
      if (s) publish(s);
      timer = setTimeout(run, Math.ceil(this.next - performance.now()));
    };
    timer = setTimeout(run, Math.ceil(this.next - performance.now()));
    return () => clearTimeout(timer);
  }

  snapshot(now = performance.now()) {
    const s = this.game.snapshot();
    if (this.probe == null || now - this.probe >= 1000) s.probe = this.probe = now;
    return s;
  }

  receive(id, m, now = performance.now()) {
    if (m?.t !== 'pong') return this.game.receive(id, m);
    const p = this.game.players.get(id);
    if (!p || m.probe !== this.probe || p.lastPong === this.probe) return;
    p.lastPong = this.probe;
    const ms = now - this.probe;
    p.ping = Math.round(p.ping == null ? ms : (p.ping * 3 + ms) / 4);
  }
}

// On an ordered channel, send only changes since the previous tick. Events and
// probes belong to one tick only. A roster change replaces the entire player list.
function changes(prev, s) {
  const delta = { ev: s.ev };
  if (s.probe != null) delta.probe = s.probe;
  for (const k of ['round', 'firstTo', 'podium', 'lobby', 'host', 'grid', 'msg'])
    if (prev[k] !== s[k]) delta[k] = s[k];
  // Fuses change every tick, but positions and owners are fixed until removal.
  if (s.bombs.length !== prev.bombs.length || s.bombs.some((b, i) => b.id !== prev.bombs[i].id))
    delta.bombs = s.bombs;
  else if (s.bombs.some((b, i) => b.t !== prev.bombs[i].t))
    delta.fuses = s.bombs.map(b => b.t);
  for (const k of ['flames', 'items'])
    if (JSON.stringify(prev[k]) !== JSON.stringify(s[k])) delta[k] = s[k];

  if (prev.players.length !== s.players.length || s.players.some((p, i) => p.id !== prev.players[i].id)) {
    delta.players = s.players;
    return delta;
  }
  s.players.forEach((p, i) => {
    const before = prev.players[i];
    for (const k in p) {
      if (p[k] === before[k]) continue;
      delta.update ??= {};
      delta.update[i] ??= {};
      delta.update[i][k] = p[k];
    }
  });
  return delta;
}

export function expand(prev, { update, fuses, probe, ...delta }) {
  const s = { ...prev, ...delta };
  if (fuses) s.bombs = prev.bombs.map((b, i) => ({ ...b, t: fuses[i] }));
  if (update) s.players = prev.players.map((p, i) => update[i] ? { ...p, ...update[i] } : p);
  return s;
}

export function broadcast(guests, prev, s, now) {
  let delta;
  for (const c of guests) {
    if (now - c.heard > 5000) { c.close(); continue; }
    // Don't build a queue of obsolete positions behind a slow connection.
    // Send a fresh baseline once it drains, and never skip one-shot effects.
    if (c.dataChannel.bufferedAmount > 4096 && !s.ev.length && s.probe == null) {
      c.synced = false;
      continue;
    }
    if (c.synced && c.metadata?.delta === 2) c.send(delta ??= changes(prev, s));
    else c.send(s);
    c.synced = true;
  }
}

// Predict local feedback only. The host still decides placements, hits and pickups.
export class Motion {
  world = new Game();
  pending = [];
  previews = [];
  seq = 0;

  direction(d, now, alt = null) {
    const input = { t: 'dir', d, alt, seq: ++this.seq };
    if (this.me) {
      const before = this.render(this.me, now);
      const { x, y, m } = before;
      const cx = Math.round(x), cy = Math.round(y), center = this.world.idx(cx, cy);
      if (d && before.d !== d) this.origin = center;
      if (m) {
        // Keep the intended intersection stable when replaying against newer
        // snapshots. A tap should still carry us out of the starting tile.
        const [dx, dy] = DIRS[m];
        const past = (x - cx) * dx + (y - cy) * dy;
        const target = past < GRACE ? center : this.world.idx(cx + dx, cy + dy);
        if (!d && target !== this.origin) input.stop = target;
        if (d) input.turn = target;
      }
      this.pending.push({ ...input, at: now });
      this.correct(before, now);
    }
    return input;
  }

  place(now) {
    const input = { t: 'bomb', seq: ++this.seq };
    if (this.me) {
      const b = this.world.placement(this.pose(this.me, now), this.visibleBombs());
      if (b) this.previews.push({ ...b, seq: input.seq });
    }
    return input;
  }

  visibleBombs() {
    return this.previews.length ? this.world.bombs.concat(this.previews) : this.world.bombs;
  }

  sync(s, id, now) {
    const before = this.me && this.round === s.round && this.me.id === id ? this.render(this.me, now) : null;
    this.received = now;
    this.world.grid = s.grid;
    this.world.bombs = s.bombs;
    this.world.players = new Map(s.players.map(p => [p.id, p]));
    this.playing = !s.lobby && !s.msg && !s.podium;
    const me = this.world.players.get(id);
    this.me = this.playing && me?.alive && me.ack != null ? me : null;
    if (!this.me || this.round !== s.round) {
      this.pending.length = this.previews.length = 0;
      this.origin = null;
    } else {
      this.pending = this.pending.filter(input => input.seq > me.ack);
      this.previews = this.previews.filter(b => b.seq > me.ack && !this.world.bombAt(b.x, b.y));
    }
    this.round = s.round;
    this.correction = null;
    if (before && this.me) this.correct(before, now);
  }

  // Ease out positional adjustments from host updates and late turns/stops.
  // The new direction still takes effect immediately.
  correct(before, now) {
    const after = this.pose(this.me, now);
    const x = before.x - after.x, y = before.y - after.y;
    this.correction = Math.abs(x) + Math.abs(y) < 1.5 ? { x, y, at: now } : null;
  }

  render(p, now) {
    const q = this.pose(p, now);
    if (p === this.me && this.correction) {
      const k = Math.exp(-(now - this.correction.at) / 65);
      q.x += this.correction.x * k;
      q.y += this.correction.y * k;
    }
    return q;
  }

  pose(p, now) {
    if (!this.playing || !p.alive) return p;
    const local = p === this.me;
    const q = { ...p, dir: p.d };
    // The host has simulated roughly one round trip behind our current inputs.
    // Account for half a tick of rounding, and bound speculation during stalls.
    const lead = local ? Math.max(0, (p.ping ?? 0) - STEP / 2) : 0;
    let at = this.received - Math.min(150, lead);
    const end = Math.min(now, this.received + (local ? 150 : 50));
    if (local && this.pending.length) {
      // Before the first ping sample, older snapshots must not restart the same step.
      at = Math.max(this.received - 150, Math.min(at, this.pending[0].at));
      for (const input of this.pending) {
        const t = Math.max(at, Math.min(end, input.at));
        this.world.move(q, (t - at) / 1000);
        at = t;
        this.world.steer(q, input);
      }
    }
    this.world.move(q, (end - at) / 1000);
    q.d = q.dir;
    return q;
  }
}
