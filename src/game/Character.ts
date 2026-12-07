import { Container, Graphics, Sprite, type Texture } from 'pixi.js';
import {
  PHYSICS,
  type ArenaBounds,
  type AttackStyle,
  type CharacterStateType,
  type DefendStyle,
  type PlayerSnapshot,
} from '../shared/protocol';

export type { ArenaBounds, CharacterStateType };
export type CharacterTextures = Partial<Record<CharacterStateType, Texture | Texture[]>>;

export interface AABB {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Represents a single playable or remote character with physics, state, and AABB collision.
 */
export class Character extends Container {
  public readonly sprite: Sprite;
  public readonly hitboxWidth: number;
  public readonly hitboxHeight: number;

  public vx = 0;
  public vy = 0;
  public health = 100;
  public readonly maxHealth = 100;
  public stamina = 100;
  public readonly maxStamina = 100;
  public isGrounded = true;
  public isRemote = false;
  public state: CharacterStateType = 'idle';
  public readonly hitTargets = new Set<Character>();

  private readonly textures: CharacterTextures;
  private readonly debugBox: Graphics;
  private readonly attackArc: Graphics;
  private readonly defendShield: Graphics;
  private readonly healthBarFill: Graphics;
  private revertTimer = 0;
  private attackTimer = 0;
  private defendTimer = 0;
  private hurtFlashTimer = 0;
  private attackDuration: number = PHYSICS.attackDuration;
  private defendDuration: number = PHYSICS.defendDuration;
  private attackStartRotation = 0;
  private attackDirection: 1 | -1 = 1;
  private attackStyle: AttackStyle = 'spin';
  private defendStyle: DefendStyle = 'parry';
  private targetX = 0;
  private targetY = 0;
  private targetRotation = 0;
  private hitboxMargin = PHYSICS.hitboxMargin;

  private readonly jumpCost = PHYSICS.jumpCost;
  private readonly attackCost = PHYSICS.attackCost;
  private readonly defendCost = PHYSICS.defendCost;
  private readonly staminaRegenRate = PHYSICS.staminaRegenRate;
  private readonly gravity = PHYSICS.gravity;
  private readonly jumpSpeed = PHYSICS.jumpSpeed;

  constructor(textures: CharacterTextures) {
    super();

    this.textures = textures;
    this.sprite = new Sprite(this.resolveFrame(textures.idle));
    this.sprite.anchor.set(0.5);

    this.hitboxWidth = this.sprite.width + this.hitboxMargin * 2;
    this.hitboxHeight = this.sprite.height + this.hitboxMargin * 2;

    this.debugBox = new Graphics()
      .rect(
        -this.hitboxWidth * 0.5,
        -this.hitboxHeight * 0.5,
        this.hitboxWidth,
        this.hitboxHeight,
      )
      .stroke({ width: 1, color: 0xf7768e });
    this.debugBox.visible = false;

    this.attackArc = new Graphics();
    this.attackArc.visible = false;

    this.defendShield = new Graphics();
    this.defendShield.visible = false;

    const barWidth = 36;
    const barHeight = 5;
    const barX = -barWidth * 0.5;
    const barY = -this.sprite.height * 0.5 - 12;

    const healthBarBg = new Graphics()
      .roundRect(barX - 1, barY - 1, barWidth + 2, barHeight + 2, 2)
      .fill(0x1a1b26)
      .stroke({ width: 1, color: 0x414868 });

    this.healthBarFill = new Graphics()
      .roundRect(0, 0, barWidth, barHeight, 1)
      .fill(0xf7768e);
    this.healthBarFill.position.set(barX, barY);

    this.addChild(
      this.attackArc,
      this.defendShield,
      this.sprite,
      this.debugBox,
      healthBarBg,
      this.healthBarFill,
    );
  }

  public get speed(): number {
    return Math.hypot(this.vx, this.vy);
  }

  public get staminaRatio(): number {
    return Math.max(0, this.stamina / this.maxStamina);
  }

  public get healthRatio(): number {
    return Math.max(0, this.health / this.maxHealth);
  }

  public get isAlive(): boolean {
    return this.health > 0;
  }

  public get isAttacking(): boolean {
    return this.attackTimer > 0;
  }

  public get isDefending(): boolean {
    return this.defendTimer > 0 && this.defendStyle === 'parry';
  }

  /**
   * Applies damage, updates the floating health bar, and triggers a brief red flash.
   */
  public takeDamage(amount: number): void {
    this.health = Math.max(0, this.health - amount);
    this.healthBarFill.scale.x = this.healthRatio;
    this.hurtFlashTimer = 0.15;
    this.sprite.tint = 0xff5555;
  }

  /**
   * Triggers the attack animation from a server event without local stamina gating.
   */
  public triggerRemoteAttack(
    rotation: number,
    direction: 1 | -1,
    style: AttackStyle = 'spin',
  ): void {
    this.sprite.rotation = rotation;
    this.attackStyle = style;
    this.attackDuration = style === 'thrust' ? PHYSICS.thrustDuration : PHYSICS.attackDuration;
    this.attackTimer = this.attackDuration;
    this.attackStartRotation = rotation;
    this.attackDirection = direction;
    if (style === 'thrust') {
      this.showThrustRange(rotation + Math.PI);
    } else {
      this.showAttackRange();
    }
    this.setState('attack', this.attackDuration);
  }

  /**
   * Triggers the defense or dash animation from a server event without local stamina gating.
   */
  public triggerRemoteDefend(rotation = 0, style: DefendStyle = 'parry'): void {
    this.defendStyle = style;
    this.defendDuration = style === 'dash' ? PHYSICS.dashDuration : PHYSICS.defendDuration;
    this.defendTimer = this.defendDuration;
    if (style === 'dash') {
      this.showDashTrail(rotation);
      this.setState('jump', this.defendDuration);
    } else {
      this.showDefendShield();
      this.setState('defend', this.defendDuration);
    }
  }

  /**
   * Syncs character state from an authoritative server snapshot.
   */
  public applySnapshot(snap: PlayerSnapshot, isLocal: boolean): void {
    const respawned = isLocal && this.health <= 0 && snap.health === PHYSICS.maxHealth;

    this.health = snap.health;
    this.healthBarFill.scale.x = this.healthRatio;

    if (isLocal) {
      if (respawned) {
        this.x = snap.x;
        this.y = snap.y;
        this.vx = snap.vx;
        this.vy = snap.vy;
        this.isGrounded = snap.isGrounded;
        this.stamina = snap.stamina;
        this.setState('idle');
        return;
      }

      // Softly reconcile only if server drifts significantly beyond normal network latency
      const expectedX = snap.x + snap.vx * 0.03;
      const expectedY = snap.y + snap.vy * 0.03;
      const drift = Math.hypot(expectedX - this.x, expectedY - this.y);
      if (drift > 300) {
        this.x = expectedX;
        this.y = expectedY;
      } else if (drift > 60) {
        this.x += (expectedX - this.x) * 0.1;
        this.y += (expectedY - this.y) * 0.1;
      }
    } else {
      this.stamina = snap.stamina;
      this.isGrounded = snap.isGrounded;
      this.vx = snap.vx;
      this.vy = snap.vy;
      this.targetX = snap.x;
      this.targetY = snap.y;
      this.targetRotation = snap.rotation;
      if (this.attackTimer <= 0 && this.defendTimer <= 0 && this.state !== snap.state) {
        this.setState(snap.state);
      }
    }
  }

  /**
   * Applies an authoritative server collision impulse immediately.
   */
  public applyCollisionState(snap: PlayerSnapshot, isLocal: boolean): void {
    this.vx = snap.vx;
    this.vy = snap.vy;
    this.isGrounded = snap.isGrounded;
    if (isLocal) {
      this.x = snap.x;
      this.y = snap.y;
    } else {
      this.targetX = snap.x;
      this.targetY = snap.y;
    }
  }

  /**
   * Toggles visibility of the debug AABB bounding box.
   */
  public setHitboxVisible(visible: boolean): void {
    this.debugBox.visible = visible;
  }

  /**
   * Returns the tight body bounding box (no margin) in world coordinates for physics collisions.
   */
  public getBodyBox(): AABB {
    const halfW = this.sprite.width * 0.5;
    const halfH = this.sprite.height * 0.5;
    return {
      left: this.x - halfW,
      right: this.x + halfW,
      top: this.y - halfH,
      bottom: this.y + halfH,
    };
  }

  /**
   * Returns the margined attack/combat hitbox in world coordinates.
   */
  public getAttackHitbox(): AABB {
    if (this.attackStyle === 'thrust') {
      const thrustAngle = this.attackStartRotation + Math.PI;
      const cx = this.x + Math.cos(thrustAngle) * PHYSICS.thrustReach;
      const cy = this.y + Math.sin(thrustAngle) * PHYSICS.thrustReach;
      const halfW = this.hitboxWidth * 0.42;
      const halfH = this.hitboxHeight * 0.42;
      return {
        left: cx - halfW,
        right: cx + halfW,
        top: cy - halfH,
        bottom: cy + halfH,
      };
    }

    const halfW = this.hitboxWidth * 0.5;
    const halfH = this.hitboxHeight * 0.5;
    return {
      left: this.x - halfW,
      right: this.x + halfW,
      top: this.y - halfH,
      bottom: this.y + halfH,
    };
  }

  /**
   * Checks whether this character's attack hitbox overlaps the target's body box.
   */
  public canHit(target: Character): boolean {
    const atk = this.getAttackHitbox();
    const body = target.getBodyBox();
    return (
      atk.left < body.right &&
      atk.right > body.left &&
      atk.top < body.bottom &&
      atk.bottom > body.top
    );
  }

  /**
   * Rotates the character sprite toward the given world coordinates.
   */
  public aimAt(worldX: number, worldY: number): void {
    if (this.attackTimer > 0) return;
    const dx = worldX - this.x;
    const dy = worldY - this.y;
    const rotation = Math.atan2(dy, dx);
    this.sprite.rotation = rotation;
    this.sprite.scale.y = rotation > Math.PI / 2 || rotation < -Math.PI / 2 ? -1 : 1;
  }

  /**
   * Launches the character opposite to its aim angle, stacking velocity when aligned.
   */
  public jump(): void {
    if (this.stamina < this.jumpCost && !this.isGrounded) return;

    this.stamina = Math.max(0, this.stamina - this.jumpCost);

    const angle = this.sprite.rotation;
    const dirX = -Math.cos(angle);
    const dirY = -Math.sin(angle);
    const jumpVx = dirX * this.jumpSpeed;
    const jumpVy = dirY * this.jumpSpeed;

    const currentSpeed = this.speed;

    if (!this.isGrounded && currentSpeed > 0) {
      const alignment = (this.vx / currentSpeed) * dirX + (this.vy / currentSpeed) * dirY;
      if (alignment > 0.5) {
        this.vx += jumpVx;
        this.vy += jumpVy;
      } else {
        this.vx = jumpVx;
        this.vy = jumpVy;
      }
    } else {
      this.vx = jumpVx;
      this.vy = jumpVy;
    }

    this.isGrounded = false;
    this.setState('jump', 2);
  }

  private resolveFrame(entry: Texture | Texture[] | undefined, index = 0): Texture | undefined {
    if (!entry) return undefined;
    return Array.isArray(entry) ? entry[index] ?? entry[0] : entry;
  }

  public setState(state: CharacterStateType, duration = 0): void {
    this.state = state;
    this.revertTimer = duration;
    const texture = this.resolveFrame(this.textures[state]) ?? this.resolveFrame(this.textures.idle);
    if (texture) {
      this.sprite.texture = texture;
    }
  }

  private showAttackRange(): void {
    const radius = Math.max(this.hitboxWidth, this.hitboxHeight) * 0.5;
    this.attackArc
      .clear()
      .circle(0, 0, radius)
      .fill({ color: 0x7dcfff, alpha: 0.25 })
      .stroke({ width: 2, color: 0x7dcfff, alpha: 0.7 });
    this.attackArc.alpha = 1;
    this.attackArc.visible = true;
  }

  private showThrustRange(rotation: number): void {
    const reach = PHYSICS.thrustReach + this.hitboxWidth * 0.42;
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    const perpX = -sin;
    const perpY = cos;
    const baseHalf = 22;
    const tipX = cos * reach;
    const tipY = sin * reach;

    this.attackArc
      .clear()
      .moveTo(perpX * baseHalf, perpY * baseHalf)
      .lineTo(tipX, tipY)
      .lineTo(-perpX * baseHalf, -perpY * baseHalf)
      .closePath()
      .fill({ color: 0xe0af68, alpha: 0.3 })
      .stroke({ width: 2, color: 0xe0af68, alpha: 0.85 });
    this.attackArc.alpha = 1;
    this.attackArc.visible = true;
  }

  private showDefendShield(): void {
    const radius = Math.max(this.sprite.width, this.sprite.height) * 0.65;
    this.defendShield
      .clear()
      .circle(0, 0, radius)
      .fill({ color: 0x9ece6a, alpha: 0.25 })
      .stroke({ width: 3, color: 0x9ece6a, alpha: 0.9 });
    this.defendShield.alpha = 1;
    this.defendShield.visible = true;
  }

  private showDashTrail(angle: number): void {
    const backX = -Math.cos(angle) * 65;
    const backY = -Math.sin(angle) * 65;
    const perpX = -Math.sin(angle) * 18;
    const perpY = Math.cos(angle) * 18;

    this.defendShield
      .clear()
      .moveTo(perpX, perpY)
      .lineTo(backX, backY)
      .lineTo(-perpX, -perpY)
      .closePath()
      .fill({ color: 0x73daca, alpha: 0.35 })
      .stroke({ width: 2, color: 0x73daca, alpha: 0.9 });
    this.defendShield.alpha = 1;
    this.defendShield.visible = true;
  }

  /**
   * Triggers a parry shield or a precision dash depending on `style`.
   */
  public defend(style: DefendStyle = 'parry', directionAngle?: number): boolean {
    if (style === 'dash') {
      if (this.stamina < PHYSICS.dashCost) return false;

      this.stamina -= PHYSICS.dashCost;
      const angle = directionAngle ?? this.sprite.rotation;
      this.vx = Math.cos(angle) * PHYSICS.dashSpeed;
      this.vy = Math.sin(angle) * PHYSICS.dashSpeed;
      this.isGrounded = false;
      this.defendStyle = 'dash';
      this.defendDuration = PHYSICS.dashDuration;
      this.defendTimer = PHYSICS.dashDuration;
      this.showDashTrail(angle);
      this.setState('jump', PHYSICS.dashDuration);
      return true;
    }

    if (this.stamina < this.defendCost) return false;

    this.stamina -= this.defendCost;
    this.defendStyle = 'parry';
    this.defendDuration = PHYSICS.defendDuration;
    this.defendTimer = PHYSICS.defendDuration;
    this.showDefendShield();
    this.setState('defend', PHYSICS.defendDuration);
    return true;
  }

  /**
   * Triggers a spin or line-thrust attack if enough stamina is available.
   */
  public attack(
    duration?: number,
    direction: 1 | -1 = 1,
    style: AttackStyle = 'spin',
  ): boolean {
    const cost = style === 'thrust' ? PHYSICS.thrustCost : this.attackCost;
    if (this.stamina < cost) return false;

    this.stamina -= cost;
    this.hitTargets.clear();
    this.attackStyle = style;
    this.attackDuration = duration ?? (style === 'thrust' ? PHYSICS.thrustDuration : PHYSICS.attackDuration);
    this.attackTimer = this.attackDuration;
    this.attackStartRotation = this.sprite.rotation;
    this.attackDirection = direction;

    if (style === 'thrust') {
      const thrustAngle = this.attackStartRotation + Math.PI;
      this.vx = Math.cos(thrustAngle) * PHYSICS.thrustSpeed;
      this.vy = Math.sin(thrustAngle) * PHYSICS.thrustSpeed;
      this.isGrounded = false;
      this.showThrustRange(thrustAngle);
    } else {
      this.showAttackRange();
    }

    this.setState('attack', this.attackDuration);
    return true;
  }

  /**
   * Advances stamina regen, timers, gravity, and arena boundary collisions.
   */
  public update(dt: number, bounds: ArenaBounds): void {
    if (this.stamina < this.maxStamina) {
      this.stamina = Math.min(this.maxStamina, this.stamina + this.staminaRegenRate * dt);
    }

    if (this.hurtFlashTimer > 0) {
      this.hurtFlashTimer -= dt;
      if (this.hurtFlashTimer <= 0) {
        this.hurtFlashTimer = 0;
        this.sprite.tint = 0xffffff;
      }
    }

    if (this.revertTimer > 0) {
      this.revertTimer -= dt;
      if (this.revertTimer <= 0) {
        this.setState('idle');
      }
    }

    if (this.defendTimer > 0) {
      this.defendTimer -= dt;
      const progress = Math.min(1, 1 - this.defendTimer / this.defendDuration);
      this.defendShield.alpha = Math.max(0, 1 - progress * 0.7);

      if (this.defendTimer <= 0) {
        this.defendTimer = 0;
        this.defendShield.visible = false;
        this.setState(this.isGrounded ? 'idle' : 'jump', 2);
      }
    }

    if (this.attackTimer > 0) {
      this.attackTimer -= dt;
      const progress = Math.min(1, 1 - this.attackTimer / this.attackDuration);
      if (this.attackStyle === 'spin') {
        this.sprite.rotation =
          this.attackStartRotation + progress * Math.PI * 2 * this.attackDirection;
      } else {
        this.sprite.rotation = this.attackStartRotation;
      }
      this.attackArc.alpha = Math.max(0, 1 - progress * 0.6);

      const attackFrames = this.textures.attack;
      if (Array.isArray(attackFrames) && attackFrames.length > 0) {
        const frameIndex = Math.min(
          attackFrames.length - 1,
          Math.floor(progress * attackFrames.length),
        );
        this.sprite.texture = attackFrames[frameIndex];
      }

      if (this.attackTimer <= 0) {
        this.attackTimer = 0;
        this.sprite.rotation = this.attackStartRotation;
        this.attackArc.visible = false;
        this.setState('jump', 2);
      }
    }

    if (this.isRemote) {
      // Dead-reckon target position between server snapshots using velocity & gravity
      if (!this.isGrounded) {
        this.vy += this.gravity * dt;
        this.targetX += this.vx * dt;
        this.targetY += this.vy * dt;
        if (this.targetY > bounds.groundY) {
          this.targetY = bounds.groundY;
        }
      }

      const lerp = 1 - Math.exp(-20 * dt);
      this.x += (this.targetX - this.x) * lerp;
      this.y += (this.targetY - this.y) * lerp;

      if (this.attackTimer <= 0) {
        this.sprite.rotation = this.targetRotation;
        this.sprite.scale.y =
          this.targetRotation > Math.PI / 2 || this.targetRotation < -Math.PI / 2 ? -1 : 1;
      }
      return;
    }

    if (!this.isGrounded) {
      this.vy += this.gravity * dt;
      this.x += this.vx * dt;
      this.y += this.vy * dt;

      const halfW = this.sprite.width * 0.5;
      const halfH = this.sprite.height * 0.5;

      if (this.x < bounds.left + halfW) {
        this.x = bounds.left + halfW;
        this.vx *= -0.5;
      } else if (this.x > bounds.right - halfW) {
        this.x = bounds.right - halfW;
        this.vx *= -0.5;
      }

      if (this.y < bounds.top + halfH) {
        this.y = bounds.top + halfH;
        if (this.vy < 0) this.vy *= -0.5;
      }

      // Land / bounce on the floor
      if (this.y >= bounds.groundY) {
        this.y = bounds.groundY;

        if (this.vy > 80) {
          this.vy *= -0.45;
          this.vx *= 0.85;
        } else {
          this.vy = 0;
          this.vx = 0;
          this.isGrounded = true;
          this.setState('idle');
        }
      }
    }
  }

  /**
   * Resolves AABB overlap and applies a bounce impulse between two characters.
   */
  public static resolveCollision(a: Character, b: Character, restitution = 0.6): boolean {
    const boxA = a.getBodyBox();
    const boxB = b.getBodyBox();

    const overlapX = Math.min(boxA.right, boxB.right) - Math.max(boxA.left, boxB.left);
    const overlapY = Math.min(boxA.bottom, boxB.bottom) - Math.max(boxA.top, boxB.top);

    if (overlapX <= 0 || overlapY <= 0) return false;

    if (overlapX < overlapY) {
      const sign = a.x < b.x ? -1 : 1;
      a.x += sign * overlapX * 0.5;
      b.x -= sign * overlapX * 0.5;

      const relVx = a.vx - b.vx;
      if (relVx * sign < 0) {
        const impulse = ((1 + restitution) * relVx) * 0.5;
        a.vx -= impulse;
        b.vx += impulse;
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
      }

      a.isGrounded = false;
      b.isGrounded = false;
    }

    return true;
  }
}
