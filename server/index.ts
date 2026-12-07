import { WebSocket, WebSocketServer } from 'ws';
import {
  ARENA_BOUNDS,
  PHYSICS,
  type AttackStyle,
  type CharacterStateType,
  type ClientMessage,
  type DefendStyle,
  type PlayerSnapshot,
  type ServerMessage,
} from '../src/shared/protocol.ts';

interface ServerPlayer extends PlayerSnapshot {
  ws: WebSocket;
  revertTimer: number;
  attackTimer: number;
  attackStyle: AttackStyle;
  defendTimer: number;
  respawnTimer: number;
  hitTargets: Set<string>;
}

const PORT = Number(process.env.PORT ?? 3001);
const TICK_RATE = 60;
const FIXED_DT = 1 / TICK_RATE;
const SNAPSHOT_EVERY_N_TICKS = 2; // 30 Hz snapshots

const wss = new WebSocketServer({ port: PORT });
const players = new Map<string, ServerPlayer>();
let nextId = 1;
let tickCount = 0;

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function broadcast(msg: ServerMessage, excludeId?: string): void {
  const payload = JSON.stringify(msg);
  for (const player of players.values()) {
    if (player.id !== excludeId && player.ws.readyState === WebSocket.OPEN) {
      player.ws.send(payload);
    }
  }
}

function toSnapshot(p: ServerPlayer): PlayerSnapshot {
  return {
    id: p.id,
    x: p.x,
    y: p.y,
    vx: p.vx,
    vy: p.vy,
    rotation: p.rotation,
    state: p.state,
    health: p.health,
    stamina: p.stamina,
    isGrounded: p.isGrounded,
  };
}

function handleJump(p: ServerPlayer, rotation: number): void {
  if (p.health <= 0) return;
  if (p.stamina < PHYSICS.jumpCost && !p.isGrounded) return;

  p.stamina = Math.max(0, p.stamina - PHYSICS.jumpCost);
  p.rotation = rotation;

  const dirX = -Math.cos(rotation);
  const dirY = -Math.sin(rotation);
  const jumpVx = dirX * PHYSICS.jumpSpeed;
  const jumpVy = dirY * PHYSICS.jumpSpeed;
  const currentSpeed = Math.hypot(p.vx, p.vy);

  if (!p.isGrounded && currentSpeed > 0) {
    const alignment = (p.vx / currentSpeed) * dirX + (p.vy / currentSpeed) * dirY;
    if (alignment > 0.5) {
      p.vx += jumpVx;
      p.vy += jumpVy;
    } else {
      p.vx = jumpVx;
      p.vy = jumpVy;
    }
  } else {
    p.vx = jumpVx;
    p.vy = jumpVy;
  }

  p.isGrounded = false;
  p.state = 'jump';
  p.revertTimer = 2;
}

function handleAttack(
  p: ServerPlayer,
  rotation: number,
  direction: 1 | -1,
  style: AttackStyle = 'spin',
): void {
  const cost = style === 'thrust' ? PHYSICS.thrustCost : PHYSICS.attackCost;
  if (p.health <= 0 || p.stamina < cost) return;

  p.stamina -= cost;
  p.rotation = rotation;
  p.attackStyle = style;
  p.attackTimer = style === 'thrust' ? PHYSICS.thrustDuration : PHYSICS.attackDuration;
  p.state = 'attack';
  p.revertTimer = p.attackTimer;
  p.hitTargets.clear();

  if (style === 'thrust') {
    const thrustAngle = rotation + Math.PI;
    p.vx = Math.cos(thrustAngle) * PHYSICS.thrustSpeed;
    p.vy = Math.sin(thrustAngle) * PHYSICS.thrustSpeed;
    p.isGrounded = false;
  }

  broadcast({ type: 'attack', id: p.id, direction, rotation, style }, p.id);
}

function handleDefend(
  p: ServerPlayer,
  rotation: number,
  style: DefendStyle = 'parry',
): void {
  if (p.health <= 0) return;

  if (style === 'dash') {
    if (p.stamina < PHYSICS.dashCost) return;
    p.stamina -= PHYSICS.dashCost;
    p.vx = Math.cos(rotation) * PHYSICS.dashSpeed;
    p.vy = Math.sin(rotation) * PHYSICS.dashSpeed;
    p.isGrounded = false;
    p.state = 'jump';
    p.revertTimer = PHYSICS.dashDuration;
    broadcast({ type: 'defend', id: p.id, rotation, style }, p.id);
    return;
  }

  if (p.stamina < PHYSICS.defendCost) return;

  p.stamina -= PHYSICS.defendCost;
  p.rotation = rotation;
  p.defendTimer = PHYSICS.defendDuration;
  p.state = 'defend';
  p.revertTimer = PHYSICS.defendDuration;

  broadcast({ type: 'defend', id: p.id, rotation, style }, p.id);
}

function stepPhysics(dt: number): void {
  for (const p of players.values()) {
    if (p.health <= 0) {
      p.respawnTimer -= dt;
      if (p.respawnTimer <= 0) {
        p.health = PHYSICS.maxHealth;
        p.stamina = PHYSICS.maxStamina;
        p.x = (Math.random() - 0.5) * 300;
        p.y = ARENA_BOUNDS.groundY;
        p.vx = 0;
        p.vy = 0;
        p.isGrounded = true;
        p.state = 'idle';
      }
      continue;
    }

    if (p.stamina < PHYSICS.maxStamina) {
      p.stamina = Math.min(PHYSICS.maxStamina, p.stamina + PHYSICS.staminaRegenRate * dt);
    }

    if (p.revertTimer > 0) {
      p.revertTimer -= dt;
      if (p.revertTimer <= 0) {
        p.state = 'idle';
      }
    }

    if (p.attackTimer > 0) {
      p.attackTimer = Math.max(0, p.attackTimer - dt);
    }

    if (p.defendTimer > 0) {
      p.defendTimer = Math.max(0, p.defendTimer - dt);
    }

    if (!p.isGrounded) {
      p.vy += PHYSICS.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;

      const halfW = PHYSICS.bodyWidth * 0.5;
      const halfH = PHYSICS.bodyHeight * 0.5;

      if (p.x < ARENA_BOUNDS.left + halfW) {
        p.x = ARENA_BOUNDS.left + halfW;
        p.vx *= -0.5;
      } else if (p.x > ARENA_BOUNDS.right - halfW) {
        p.x = ARENA_BOUNDS.right - halfW;
        p.vx *= -0.5;
      }

      if (p.y < ARENA_BOUNDS.top + halfH) {
        p.y = ARENA_BOUNDS.top + halfH;
        if (p.vy < 0) p.vy *= -0.5;
      }

      if (p.y >= ARENA_BOUNDS.groundY) {
        p.y = ARENA_BOUNDS.groundY;
        if (p.vy > 80) {
          p.vy *= -0.45;
          p.vx *= 0.85;
        } else {
          p.vy = 0;
          p.vx = 0;
          p.isGrounded = true;
          p.state = 'idle';
        }
      }
    }
  }

  // Pairwise body collisions & attack hits
  const list = Array.from(players.values());
  const halfW = PHYSICS.bodyWidth * 0.5;
  const halfH = PHYSICS.bodyHeight * 0.5;
  const atkHalfW = halfW + PHYSICS.hitboxMargin;
  const atkHalfH = halfH + PHYSICS.hitboxMargin;

  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (a.health <= 0 || b.health <= 0) continue;

      const overlapX = Math.min(a.x + halfW, b.x + halfW) - Math.max(a.x - halfW, b.x - halfW);
      const overlapY = Math.min(a.y + halfH, b.y + halfH) - Math.max(a.y - halfH, b.y - halfH);

      if (overlapX > 0 && overlapY > 0) {
        const restitution = 0.6;
        let bounced = false;

        if (overlapX < overlapY) {
          const sign = a.x < b.x ? -1 : 1;
          a.x += sign * overlapX * 0.5;
          b.x -= sign * overlapX * 0.5;
          const relVx = a.vx - b.vx;
          if (relVx * sign < 0) {
            const impulse = ((1 + restitution) * relVx) * 0.5;
            a.vx -= impulse;
            b.vx += impulse;
            bounced = true;
          }
        } else {
          const sign = a.y < b.y ? -1 : 1;
          a.y += sign * overlapY * 0.5;
          b.y -= sign * overlapY * 0.5;
          const relVy = a.vy - b.vy;
          if (relVy * sign < 0) {
            const impulse = ((1 + restitution) * relVy) * 0.5;
            a.vy -= impulse;
            b.vy += impulse;
            bounced = true;
          }
          if (a.y < ARENA_BOUNDS.groundY) a.isGrounded = false;
          if (b.y < ARENA_BOUNDS.groundY) b.isGrounded = false;
        }

        if (bounced) {
          broadcast({
            type: 'collision',
            players: [toSnapshot(a), toSnapshot(b)],
          });
        }
      }
    }
  }

  // Attack hit detection
  for (const attacker of list) {
    if (attacker.attackTimer <= 0 || attacker.health <= 0) continue;

    for (const victim of list) {
      if (victim === attacker || victim.health <= 0 || attacker.hitTargets.has(victim.id)) continue;

      let hits: boolean;
      if (attacker.attackStyle === 'thrust') {
        const thrustAngle = attacker.rotation + Math.PI;
        const cx = attacker.x + Math.cos(thrustAngle) * PHYSICS.thrustReach;
        const cy = attacker.y + Math.sin(thrustAngle) * PHYSICS.thrustReach;
        const thrustHalfW = atkHalfW * 0.84;
        const thrustHalfH = atkHalfH * 0.84;
        hits =
          cx - thrustHalfW < victim.x + halfW &&
          cx + thrustHalfW > victim.x - halfW &&
          cy - thrustHalfH < victim.y + halfH &&
          cy + thrustHalfH > victim.y - halfH;
      } else {
        hits =
          attacker.x - atkHalfW < victim.x + halfW &&
          attacker.x + atkHalfW > victim.x - halfW &&
          attacker.y - atkHalfH < victim.y + halfH &&
          attacker.y + atkHalfH > victim.y - halfH;
      }

      if (!hits) continue;

      attacker.hitTargets.add(victim.id);
      const relativeSpeed = Math.hypot(attacker.vx - victim.vx, attacker.vy - victim.vy);
      const rawDamage = Math.round(15 + relativeSpeed * 0.03);

      if (victim.defendTimer > 0) {
        const chipDamage = Math.max(1, Math.round(rawDamage * PHYSICS.defendDamageRatio));
        const counterDamage = Math.max(1, Math.round(rawDamage * PHYSICS.defendCounterRatio));

        victim.health = Math.max(0, victim.health - chipDamage);
        if (victim.health === 0) victim.respawnTimer = 2;
        victim.vx *= PHYSICS.defendSpeedFactor;
        victim.vy *= PHYSICS.defendSpeedFactor;

        attacker.health = Math.max(0, attacker.health - counterDamage);
        if (attacker.health === 0) attacker.respawnTimer = 2;

        broadcast({
          type: 'hit',
          attackerId: attacker.id,
          victimId: victim.id,
          damage: chipDamage,
          vx: victim.vx,
          vy: victim.vy,
        });
        broadcast({
          type: 'hit',
          attackerId: victim.id,
          victimId: attacker.id,
          damage: counterDamage,
          vx: attacker.vx,
          vy: attacker.vy,
        });
        continue;
      }

      const damage = rawDamage;
      victim.health = Math.max(0, victim.health - damage);
      if (victim.health === 0) {
        victim.respawnTimer = 2;
      }

      const dx = victim.x - attacker.x;
      const dy = victim.y - attacker.y;
      const dist = Math.hypot(dx, dy) || 1;
      victim.vx += (dx / dist) * 500;
      victim.vy += (dy / dist) * 500 - 200;
      victim.isGrounded = false;

      broadcast({
        type: 'hit',
        attackerId: attacker.id,
        victimId: victim.id,
        damage,
        vx: victim.vx,
        vy: victim.vy,
      });
    }
  }
}

wss.on('connection', (ws) => {
  const id = `p${nextId++}`;
  const spawnX = (Math.random() - 0.5) * 200;

  const player: ServerPlayer = {
    id,
    ws,
    x: spawnX,
    y: ARENA_BOUNDS.groundY,
    vx: 0,
    vy: 0,
    rotation: 0,
    state: 'idle' as CharacterStateType,
    health: PHYSICS.maxHealth,
    stamina: PHYSICS.maxStamina,
    isGrounded: true,
    revertTimer: 0,
    attackTimer: 0,
    attackStyle: 'spin',
    defendTimer: 0,
    respawnTimer: 0,
    hitTargets: new Set(),
  };

  players.set(id, player);

  send(ws, {
    type: 'welcome',
    id,
    players: Array.from(players.values()).map(toSnapshot),
  });

  broadcast({ type: 'player_joined', player: toSnapshot(player) }, id);
  console.log(`[server] ${id} connected (total: ${players.size})`);

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString()) as ClientMessage;
      if (msg.type === 'aim') {
        player.rotation = msg.rotation;
      } else if (msg.type === 'jump') {
        handleJump(player, msg.rotation);
      } else if (msg.type === 'attack') {
        handleAttack(player, msg.rotation, msg.direction, msg.style);
      } else if (msg.type === 'defend') {
        handleDefend(player, msg.rotation, msg.style);
      }
    } catch {
      // Ignore malformed packets
    }
  });

  ws.on('close', () => {
    players.delete(id);
    broadcast({ type: 'player_left', id });
    console.log(`[server] ${id} disconnected (total: ${players.size})`);
  });
});

let lastTime = performance.now();
let accumulator = 0;

setInterval(() => {
  const now = performance.now();
  const elapsed = Math.min((now - lastTime) / 1000, 0.1);
  lastTime = now;
  accumulator += elapsed;

  while (accumulator >= FIXED_DT) {
    stepPhysics(FIXED_DT);
    accumulator -= FIXED_DT;
    tickCount++;

    if (tickCount % SNAPSHOT_EVERY_N_TICKS === 0 && players.size > 0) {
      broadcast({
        type: 'snapshot',
        players: Array.from(players.values()).map(toSnapshot),
      });
    }
  }
}, 8);

console.log(`[server] WebSocket game server listening on ws://localhost:${PORT}`);
