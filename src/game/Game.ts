import {
  Application,
  Assets,
  Container,
  Graphics,
  Sprite,
  Text,
  Texture,
  TextureStyle,
  TilingSprite,
  type Ticker,
} from 'pixi.js';
import cat1Url from '../assets/cat1.png';
import cat1Jump from '../assets/cat1-jump.png';
import cat1Attack1 from '../assets/cat1-attack-1.png';
import cat1Attack2 from '../assets/cat1-attack2.png';
import cat1Attack3 from '../assets/cat1-attack3.png';
import cat1Attack4 from '../assets/cat1-attack4.png';
import swordUrl from '../assets/sword.png';
import { Character, type CharacterTextures } from './Character';
import { NetworkClient } from '../net/NetworkClient';
import {
  ARENA_BOUNDS,
  PHYSICS,
  type AttackStyle,
  type DefendStyle,
  type PlayerSnapshot,
  type ServerMessage,
} from '../shared/protocol';

/**
 * Core game class managing the PixiJS 8 Application, arena, HUD, networking, and character updates.
 */
export class Game {
  public readonly app: Application;
  public readonly world: Container;

  private background!: TilingSprite;
  private healthBarFill!: Graphics;
  private staminaBarFill!: Graphics;
  private minimapContainer!: Container;
  private minimapDots!: Graphics;

  private readonly minimapWidth = 180;
  private readonly minimapHeight = 144;

  private isLeftDown = false;
  private isRightDown = false;
  private didBothButtonsThisHold = false;
  private lastAimAngle = 0;
  private sweptAngle = 0;
  private dragStartX = 0;
  private dragStartY = 0;
  private lastMoveX = 0;
  private lastMoveY = 0;
  private lastMoveTime = 0;
  private didChargeThisHold = false;
  private chargeMode: 'attack' | 'defend' | null = null;
  private attackStyle: AttackStyle = 'spin';
  private chargeTimer = 0;
  private chargeDirection: 1 | -1 = 1;
  private readonly maxChargeDuration = 2;

  private chargeIndicator!: Container;
  private chargeRing!: Graphics;
  private chargeSword!: Sprite;
  private chargeShieldIcon!: Graphics;

  private catTextures: CharacterTextures = {};
  private players = new Map<string, Character>();
  private localPlayerId = 'local';
  private localPlayer!: Character;
  private damagePopups: { text: Text; timer: number; duration: number }[] = [];
  private cameraX = 0;
  private cameraY = 0;
  private shakeIntensity = 0;
  private isMobile = false;

  private leftJoystick?: {
    container: Container;
    base: Graphics;
    knob: Graphics;
    label: Text;
    radius: number;
    pointerId: number | null;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    lastTime: number;
  };
  private rightJoystick?: {
    container: Container;
    base: Graphics;
    knob: Graphics;
    label: Text;
    radius: number;
    pointerId: number | null;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    lastTime: number;
  };

  private readonly network = new NetworkClient();
  private readonly arenaBounds = ARENA_BOUNDS;

  constructor() {
    this.app = new Application();
    this.world = new Container();
  }

  /**
   * Initializes the PixiJS renderer and mounts the canvas into the given container element.
   */
  public async init(mountEl: HTMLElement): Promise<void> {
    // Crisp nearest-neighbor scaling for pixel-art sprites
    TextureStyle.defaultOptions.scaleMode = 'nearest';

    await this.app.init({
      background: '#1a1b26',
      resizeTo: window,
      antialias: false,
      roundPixels: true,
      resolution: window.devicePixelRatio || 1,
      autoDensity: true,
    });

    mountEl.appendChild(this.app.canvas);
    this.app.canvas.style.touchAction = 'none';
    this.app.stage.addChild(this.world);

    this.isMobile = this.isPhone();

    await this.setupScene();
    this.setupInput();
    if (this.isMobile) {
      this.setupMobileJoysticks();
    }
    this.centerWorld();
    this.connectMultiplayer();

    const handleResize = () => {
      this.centerWorld();
      this.layoutHud();
      this.layoutJoysticks();
    };
    this.app.renderer.on('resize', handleResize);
    window.addEventListener('orientationchange', () => {
      setTimeout(handleResize, 100);
    });
    this.app.ticker.add((ticker) => this.update(ticker));
  }

  private isPhone(): boolean {
    const isMobileUA =
      (navigator as Navigator & { userAgentData?: { mobile: boolean } }).userAgentData?.mobile ??
      /Android|iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
    if (isMobileUA) return true;

    const hasCoarsePrimary = window.matchMedia('(pointer: coarse)').matches;
    const hasFinePointer = window.matchMedia('(any-pointer: fine)').matches;
    return hasCoarsePrimary && !hasFinePointer;
  }

  /**
   * Spawns a character into the world using the shared loaded textures.
   */
  public spawnCharacter(id: string, x = 0, y = this.arenaBounds.groundY, isRemote = false): Character {
    const character = new Character(this.catTextures);
    character.isRemote = isRemote;
    character.position.set(x, y);
    this.players.set(id, character);
    this.world.addChild(character);
    return character;
  }

  private connectMultiplayer(): void {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = import.meta.env.VITE_WS_URL ?? `${protocol}//${window.location.host}/ws`;
    this.network.connect(wsUrl, {
      onConnect: () => console.log('[net] Connected to game server'),
      onDisconnect: () => console.log('[net] Disconnected (running offline)'),
      onMessage: (msg) => this.handleServerMessage(msg),
    });
  }

  private handleServerMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case 'welcome': {
        this.players.delete(this.localPlayerId);
        this.localPlayerId = msg.id;
        this.players.set(this.localPlayerId, this.localPlayer);

        for (const snap of msg.players) {
          this.upsertPlayerFromSnapshot(snap);
        }
        break;
      }
      case 'player_joined': {
        if (msg.player.id !== this.localPlayerId) {
          this.upsertPlayerFromSnapshot(msg.player);
        }
        break;
      }
      case 'player_left': {
        const leaving = this.players.get(msg.id);
        if (leaving && leaving !== this.localPlayer) {
          leaving.destroy({ children: true });
          this.players.delete(msg.id);
        }
        break;
      }
      case 'snapshot': {
        for (const snap of msg.players) {
          this.upsertPlayerFromSnapshot(snap);
        }
        break;
      }
      case 'attack': {
        const attacker = this.players.get(msg.id);
        if (attacker && attacker !== this.localPlayer) {
          attacker.triggerRemoteAttack(msg.rotation, msg.direction, msg.style);
        }
        break;
      }
      case 'defend': {
        const defender = this.players.get(msg.id);
        if (defender && defender !== this.localPlayer) {
          defender.triggerRemoteDefend(msg.rotation, msg.style);
        }
        break;
      }
      case 'collision': {
        for (const snap of msg.players) {
          const character = this.players.get(snap.id);
          if (character) {
            character.applyCollisionState(snap, snap.id === this.localPlayerId);
          }
        }
        break;
      }
      case 'hit': {
        const victim = this.players.get(msg.victimId);
        if (!victim) break;

        victim.takeDamage(msg.damage);
        victim.vx = msg.vx;
        victim.vy = msg.vy;
        victim.isGrounded = false;

        if (msg.attackerId === this.localPlayerId || msg.victimId === this.localPlayerId) {
          this.shakeIntensity = Math.max(this.shakeIntensity, Math.min(14, 6 + msg.damage * 0.15));
        }

        if (msg.attackerId === this.localPlayerId) {
          this.spawnDamagePopup(
            victim.x,
            victim.y - victim.sprite.height * 0.5 - 18,
            msg.damage,
          );
        }
        break;
      }
    }
  }

  private upsertPlayerFromSnapshot(snap: PlayerSnapshot): void {
    const isLocal = snap.id === this.localPlayerId;
    let character = this.players.get(snap.id);
    if (!character) {
      character = this.spawnCharacter(snap.id, snap.x, snap.y, !isLocal);
    }
    character.applySnapshot(snap, isLocal);
  }

  private async setupScene(): Promise<void> {
    const tileGraphic = new Graphics()
      .rect(0, 0, 256, 256)
      .fill(0x1a1b26)
      .stroke({ width: 1, color: 0x292e42 });

    const tileTexture = this.app.renderer.generateTexture(tileGraphic);
    tileGraphic.destroy();

    this.background = new TilingSprite({
      texture: tileTexture,
      width: 10000,
      height: 10000,
    });
    this.background.position.set(-5000, -8000);
    this.world.addChild(this.background);

    const loaded = await Assets.load<Texture>([
      cat1Url,
      cat1Jump,
      cat1Attack1,
      cat1Attack2,
      cat1Attack3,
      cat1Attack4,
      swordUrl,
    ]);
    this.catTextures = {
      idle: loaded[cat1Url],
      jump: loaded[cat1Jump],
      attack: [
        loaded[cat1Attack1],
        loaded[cat1Attack2],
        loaded[cat1Attack3],
        loaded[cat1Attack4],
      ],
    };

    this.localPlayer = this.spawnCharacter(this.localPlayerId, 0, this.arenaBounds.groundY);
    this.setupChargeIndicator(loaded[swordUrl]);

    const floorY = this.arenaBounds.groundY + this.localPlayer.sprite.height * 0.5;
    const arenaBorder = new Graphics()
      .rect(
        this.arenaBounds.left,
        this.arenaBounds.top,
        this.arenaBounds.right - this.arenaBounds.left,
        floorY - this.arenaBounds.top,
      )
      .stroke({ width: 4, color: 0x7aa2f7 });

    // Place border behind characters
    this.world.addChildAt(arenaBorder, 1);

    this.setupHud();
  }

  private setupChargeIndicator(swordTexture: Texture): void {
    this.chargeIndicator = new Container();
    this.chargeIndicator.position.set(0, -this.localPlayer.sprite.height * 0.5 - 38);
    this.chargeIndicator.visible = false;

    this.chargeRing = new Graphics();

    this.chargeSword = new Sprite(swordTexture);
    this.chargeSword.anchor.set(0.5);
    const maxDim = Math.max(swordTexture.width, swordTexture.height) || 1;
    const scale = 26 / maxDim;
    this.chargeSword.scale.set(scale);

    this.chargeShieldIcon = new Graphics()
      .moveTo(0, -10)
      .lineTo(9, -6)
      .lineTo(8, 3)
      .lineTo(0, 11)
      .lineTo(-8, 3)
      .lineTo(-9, -6)
      .closePath()
      .fill({ color: 0x9ece6a, alpha: 0.9 })
      .stroke({ width: 1.5, color: 0xffffff, alpha: 0.9 });
    this.chargeShieldIcon.visible = false;

    this.chargeIndicator.addChild(this.chargeRing, this.chargeSword, this.chargeShieldIcon);
    this.localPlayer.addChild(this.chargeIndicator);
  }

  private updateChargeIndicator(): void {
    if (!this.chargeMode) {
      this.chargeIndicator.visible = false;
      return;
    }

    const isDefend = this.chargeMode === 'defend';
    const isThrust = !isDefend && this.attackStyle === 'thrust';
    const radius = 20;
    const ratio = Math.max(0, Math.min(1, this.chargeTimer / this.maxChargeDuration));
    const cost = isDefend
      ? PHYSICS.defendCost
      : isThrust
        ? PHYSICS.thrustCost
        : PHYSICS.attackCost;
    const hasStamina = this.localPlayer.stamina >= cost;
    const activeColor = isDefend ? 0x9ece6a : isThrust ? 0xe0af68 : 0x7dcfff;

    this.chargeSword.visible = !isDefend;
    this.chargeShieldIcon.visible = isDefend;
    this.chargeSword.rotation = isThrust ? this.localPlayer.sprite.rotation + Math.PI : 0;

    const icon = isDefend ? this.chargeShieldIcon : this.chargeSword;
    icon.tint = hasStamina ? 0xffffff : 0x666666;
    icon.alpha = hasStamina ? 1 : 0.45;

    const startAngle = -Math.PI / 2;
    const endAngle = startAngle + Math.PI * 2 * ratio;

    this.chargeRing
      .clear()
      .circle(0, 0, radius)
      .fill({ color: 0x1a1b26, alpha: 0.55 })
      .stroke({ width: 3, color: 0x414868, alpha: 0.65 });

    if (ratio > 0) {
      this.chargeRing
        .moveTo(Math.cos(startAngle) * radius, Math.sin(startAngle) * radius)
        .arc(0, 0, radius, startAngle, endAngle)
        .stroke({
          width: 3,
          color: hasStamina ? activeColor : 0x666666,
          alpha: hasStamina ? 0.95 : 0.5,
        });
    }

    this.chargeIndicator.visible = true;
  }

  private cancelCharge(): void {
    this.chargeMode = null;
    this.chargeTimer = 0;
    this.chargeIndicator.visible = false;
  }

  private setupHud(): void {
    const barWidth = 180;
    const barHeight = 14;
    const staminaY = 20;
    const hud = new Container();
    hud.position.set(24, 24);

    // Health bar (top)
    const healthBg = new Graphics()
      .roundRect(0, 0, barWidth, barHeight, 4)
      .fill(0x292e42)
      .stroke({ width: 2, color: 0x414868 });

    this.healthBarFill = new Graphics()
      .roundRect(0, 0, barWidth - 4, barHeight - 4, 3)
      .fill(0xf7768e);
    this.healthBarFill.position.set(2, 2);

    // Stamina bar (below health bar)
    const staminaBg = new Graphics()
      .roundRect(0, staminaY, barWidth, barHeight, 4)
      .fill(0x292e42)
      .stroke({ width: 2, color: 0x414868 });

    this.staminaBarFill = new Graphics()
      .roundRect(0, 0, barWidth - 4, barHeight - 4, 3)
      .fill(0x9ece6a);
    this.staminaBarFill.position.set(2, staminaY + 2);

    hud.addChild(healthBg, this.healthBarFill, staminaBg, this.staminaBarFill);

    // Minimap (top-right)
    this.minimapContainer = new Container();
    const mapBg = new Graphics()
      .roundRect(0, 0, this.minimapWidth, this.minimapHeight, 6)
      .fill({ color: 0x16161e, alpha: 0.85 })
      .stroke({ width: 2, color: 0x7aa2f7 });

    this.minimapDots = new Graphics();
    this.minimapContainer.addChild(mapBg, this.minimapDots);
    this.layoutHud();

    this.app.stage.addChild(hud, this.minimapContainer);
  }

  private layoutHud(): void {
    if (!this.minimapContainer) return;
    const mapScale = this.isMobile && this.app.screen.width < 520 ? 0.72 : 1;
    this.minimapContainer.scale.set(mapScale);
    const padding = this.isMobile ? 16 : 24;
    this.minimapContainer.position.set(
      this.app.screen.width - this.minimapWidth * mapScale - padding,
      padding,
    );
  }

  private updateMinimap(): void {
    const arenaWidth = this.arenaBounds.right - this.arenaBounds.left;
    const arenaHeight = this.arenaBounds.groundY - this.arenaBounds.top;

    this.minimapDots.clear();

    for (const character of this.players.values()) {
      if (!character.isAlive) continue;

      const nx = Math.max(0, Math.min(1, (character.x - this.arenaBounds.left) / arenaWidth));
      const ny = Math.max(0, Math.min(1, (character.y - this.arenaBounds.top) / arenaHeight));

      const dotX = nx * this.minimapWidth;
      const dotY = ny * this.minimapHeight;

      const isLocal = character === this.localPlayer;
      this.minimapDots
        .circle(dotX, dotY, isLocal ? 4 : 3.5)
        .fill(isLocal ? 0x9ece6a : 0xf7768e);
    }
  }

  private setupInput(): void {
    this.app.stage.eventMode = 'static';
    this.app.stage.hitArea = this.app.screen;

    window.addEventListener('contextmenu', (e) => e.preventDefault());

    if (this.isMobile) {
      return;
    }

    window.addEventListener('blur', () => {
      this.isLeftDown = false;
      this.isRightDown = false;
      this.didBothButtonsThisHold = false;
      this.cancelCharge();
    });

    window.addEventListener('mouseup', (e) => {
      if (e.button === 0) {
        if (!this.isLeftDown) return;
        this.isLeftDown = false;
      } else if (e.button === 2) {
        if (!this.isRightDown) return;
        this.isRightDown = false;
      } else {
        return;
      }

      if (this.chargeMode === 'attack' && this.attackStyle === 'thrust') {
        this.cancelCharge();
        this.triggerAttack(1, 'thrust');
      } else if (e.button === 0 && !this.didBothButtonsThisHold) {
        if (this.chargeMode === 'attack') {
          const direction = this.chargeDirection;
          this.cancelCharge();
          this.triggerAttack(direction, 'spin');
        } else if (!this.didChargeThisHold) {
          this.triggerJump();
        }
      } else if (e.button === 2 && !this.didBothButtonsThisHold) {
        if (this.chargeMode === 'defend') {
          this.cancelCharge();
          this.triggerDefend('parry');
        }
      }

      if (!this.isLeftDown && !this.isRightDown) {
        this.didBothButtonsThisHold = false;
      }
    });

    window.addEventListener('mousedown', (e) => {
      const rect = this.app.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      this.dragStartX = x;
      this.dragStartY = y;
      this.lastMoveX = x;
      this.lastMoveY = y;
      this.lastMoveTime = performance.now();

      if (e.button === 0) {
        this.isLeftDown = true;
      } else if (e.button === 2) {
        this.isRightDown = true;
      } else {
        return;
      }

      if (this.isLeftDown && this.isRightDown) {
        this.didBothButtonsThisHold = true;
        this.didChargeThisHold = true;
        this.chargeMode = 'attack';
        this.attackStyle = 'thrust';
        this.chargeTimer = this.maxChargeDuration;
        this.chargeDirection = 1;
        this.updateChargeIndicator();
        return;
      }

      if (e.button === 0) {
        this.didChargeThisHold = false;
        this.cancelCharge();
        this.sweptAngle = 0;
        this.lastAimAngle = this.localPlayer.sprite.rotation;
      } else if (e.button === 2) {
        this.didChargeThisHold = true;
        this.chargeMode = 'defend';
        this.chargeTimer = this.maxChargeDuration;
        this.updateChargeIndicator();
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.repeat) return;
      if (e.code === 'Space') {
        e.preventDefault();
        this.triggerJump();
      }
    });

    this.app.stage.on('pointermove', (e) => {
      const mouseInWorld = this.world.toLocal(e.global);
      this.localPlayer.aimAt(mouseInWorld.x, mouseInWorld.y);
      this.network.sendAim(this.localPlayer.sprite.rotation);

      if (this.isLeftDown && !this.isRightDown && !this.didChargeThisHold) {
        const dist = Math.hypot(mouseInWorld.x - this.localPlayer.x, mouseInWorld.y - this.localPlayer.y);
        if (dist < 20) return;

        const currentAngle = this.localPlayer.sprite.rotation;
        let delta = currentAngle - this.lastAimAngle;

        if (delta > Math.PI) delta -= Math.PI * 2;
        if (delta < -Math.PI) delta += Math.PI * 2;

        this.sweptAngle += delta;
        this.lastAimAngle = currentAngle;

        if (Math.abs(this.sweptAngle) >= Math.PI * 0.65) {
          this.didChargeThisHold = true;
          this.chargeMode = 'attack';
          this.attackStyle = 'spin';
          this.chargeTimer = this.maxChargeDuration;
          this.chargeDirection = this.sweptAngle >= 0 ? 1 : -1;
          this.updateChargeIndicator();
        }
      } else if (this.isRightDown && !this.isLeftDown && this.chargeMode === 'defend') {
        const now = performance.now();
        const dtSec = Math.max(0.001, (now - this.lastMoveTime) / 1000);
        const stepDist = Math.hypot(e.global.x - this.lastMoveX, e.global.y - this.lastMoveY);
        const speed = stepDist / dtSec;
        const totalDist = Math.hypot(e.global.x - this.dragStartX, e.global.y - this.dragStartY);

        this.lastMoveX = e.global.x;
        this.lastMoveY = e.global.y;
        this.lastMoveTime = now;

        if (speed >= 900 && totalDist >= 35) {
          const dashAngle = Math.atan2(e.global.y - this.dragStartY, e.global.x - this.dragStartX);
          this.cancelCharge();
          this.triggerDefend('dash', dashAngle);
        }
      }
    });
  }

  private createJoystick(labelText: string, accentColor: number) {
    const container = new Container();
    const base = new Graphics();
    const knob = new Graphics();
    const label = new Text({
      text: labelText,
      style: {
        fill: accentColor,
        fontFamily: 'monospace',
        fontSize: 11,
        fontWeight: 'bold',
      },
    });
    label.anchor.set(0.5);

    container.addChild(base, knob, label);
    this.app.stage.addChild(container);

    return {
      container,
      base,
      knob,
      label,
      radius: 54,
      pointerId: null as number | null,
      startX: 0,
      startY: 0,
      lastX: 0,
      lastY: 0,
      lastTime: 0,
    };
  }

  private drawJoystickGraphics(
    stick: NonNullable<Game['leftJoystick']>,
    accentColor: number,
  ): void {
    const r = stick.radius;
    const knobR = r * 0.42;

    stick.base
      .clear()
      .circle(0, 0, r)
      .fill({ color: 0x16161e, alpha: 0.45 })
      .stroke({ width: 2.5, color: accentColor, alpha: 0.65 });

    stick.knob
      .clear()
      .circle(0, 0, knobR)
      .fill({ color: accentColor, alpha: 0.5 })
      .stroke({ width: 2, color: 0xffffff, alpha: 0.75 });

    stick.label.position.set(0, -r - 12);
  }

  private layoutJoysticks(): void {
    if (!this.leftJoystick || !this.rightJoystick) return;

    const w = this.app.screen.width;
    const h = this.app.screen.height;
    const shortSide = Math.min(w, h);
    const radius = Math.max(44, Math.min(62, shortSide * 0.125));
    const marginX = Math.max(20, w * 0.045) + radius;
    const marginY = Math.max(22, h * 0.055) + radius;

    this.leftJoystick.radius = radius;
    this.rightJoystick.radius = radius;

    this.drawJoystickGraphics(this.leftJoystick, 0x7dcfff);
    this.drawJoystickGraphics(this.rightJoystick, 0x9ece6a);

    this.leftJoystick.container.position.set(marginX, h - marginY);
    this.rightJoystick.container.position.set(w - marginX, h - marginY);

    if (this.leftJoystick.pointerId === null) {
      this.leftJoystick.knob.position.set(0, 0);
    }
    if (this.rightJoystick.pointerId === null) {
      this.rightJoystick.knob.position.set(0, 0);
    }
  }

  private setupMobileJoysticks(): void {
    this.leftJoystick = this.createJoystick('AIM / JUMP', 0x7dcfff);
    this.rightJoystick = this.createJoystick('ATK / DEF', 0x9ece6a);
    this.layoutJoysticks();

    let rightHasAngle = false;
    let rightLastAngle = 0;
    let rightDidFastFlick = false;
    let rightDashAngle = 0;

    const getCanvasPos = (e: PointerEvent) => {
      const rect = this.app.canvas.getBoundingClientRect();
      return {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      };
    };

    const resetJoystick = (stick: NonNullable<Game['leftJoystick']>) => {
      stick.pointerId = null;
      stick.knob.position.set(0, 0);
    };

    window.addEventListener('blur', () => {
      if (this.leftJoystick) resetJoystick(this.leftJoystick);
      if (this.rightJoystick) resetJoystick(this.rightJoystick);
      this.isLeftDown = false;
      this.isRightDown = false;
      this.didBothButtonsThisHold = false;
      this.cancelCharge();
    });

    window.addEventListener('pointerdown', (e) => {
      if (!this.leftJoystick || !this.rightJoystick) return;
      const pos = getCanvasPos(e);
      const isLeftSide = pos.x < this.app.screen.width * 0.5;
      const now = performance.now();

      if (isLeftSide && this.leftJoystick.pointerId === null) {
        this.leftJoystick.pointerId = e.pointerId;
        this.leftJoystick.startX = pos.x;
        this.leftJoystick.startY = pos.y;
        this.leftJoystick.lastX = pos.x;
        this.leftJoystick.lastY = pos.y;
        this.leftJoystick.lastTime = now;
        this.isLeftDown = true;

        if (this.isLeftDown && this.isRightDown) {
          this.didBothButtonsThisHold = true;
          this.didChargeThisHold = true;
          this.chargeMode = 'attack';
          this.attackStyle = 'thrust';
          this.chargeTimer = this.maxChargeDuration;
          this.chargeDirection = 1;
          this.updateChargeIndicator();
        }
      } else if (!isLeftSide && this.rightJoystick.pointerId === null) {
        this.rightJoystick.pointerId = e.pointerId;
        this.rightJoystick.startX = pos.x;
        this.rightJoystick.startY = pos.y;
        this.rightJoystick.lastX = pos.x;
        this.rightJoystick.lastY = pos.y;
        this.rightJoystick.lastTime = now;
        this.isRightDown = true;

        if (this.isLeftDown && this.isRightDown) {
          this.didBothButtonsThisHold = true;
          this.didChargeThisHold = true;
          this.chargeMode = 'attack';
          this.attackStyle = 'thrust';
          this.chargeTimer = this.maxChargeDuration;
          this.chargeDirection = 1;
          this.updateChargeIndicator();
        } else {
          this.didChargeThisHold = true;
          this.chargeMode = 'defend';
          this.chargeTimer = this.maxChargeDuration;
          this.sweptAngle = 0;
          rightHasAngle = false;
          rightDidFastFlick = false;
          this.updateChargeIndicator();
        }
      }
    });

    window.addEventListener('pointermove', (e) => {
      if (!this.leftJoystick || !this.rightJoystick) return;
      const pos = getCanvasPos(e);

      if (e.pointerId === this.leftJoystick.pointerId) {
        const dx = pos.x - this.leftJoystick.container.x;
        const dy = pos.y - this.leftJoystick.container.y;
        const dist = Math.hypot(dx, dy);
        const clamped = Math.min(dist, this.leftJoystick.radius);
        const angle = Math.atan2(dy, dx);

        this.leftJoystick.knob.position.set(
          Math.cos(angle) * clamped,
          Math.sin(angle) * clamped,
        );

        if (dist >= 10) {
          this.localPlayer.aimAt(this.localPlayer.x - dx, this.localPlayer.y - dy);
          this.network.sendAim(this.localPlayer.sprite.rotation);
        }
      } else if (e.pointerId === this.rightJoystick.pointerId) {
        const dx = pos.x - this.rightJoystick.container.x;
        const dy = pos.y - this.rightJoystick.container.y;
        const dist = Math.hypot(dx, dy);
        const clamped = Math.min(dist, this.rightJoystick.radius);
        const angle = Math.atan2(dy, dx);

        this.rightJoystick.knob.position.set(
          Math.cos(angle) * clamped,
          Math.sin(angle) * clamped,
        );

        if (this.isRightDown && !this.isLeftDown && this.chargeMode === 'defend') {
          if (dist >= this.rightJoystick.radius * 0.35) {
            if (!rightHasAngle) {
              rightLastAngle = angle;
              rightHasAngle = true;
            } else {
              let delta = angle - rightLastAngle;
              if (delta > Math.PI) delta -= Math.PI * 2;
              if (delta < -Math.PI) delta += Math.PI * 2;

              this.sweptAngle += delta;
              rightLastAngle = angle;

              if (Math.abs(this.sweptAngle) >= Math.PI * 0.65) {
                this.chargeMode = 'attack';
                this.attackStyle = 'spin';
                this.chargeTimer = this.maxChargeDuration;
                this.chargeDirection = this.sweptAngle >= 0 ? 1 : -1;
                this.updateChargeIndicator();
                return;
              }
            }
          }

          const now = performance.now();
          const dtSec = Math.max(0.001, (now - this.rightJoystick.lastTime) / 1000);
          const stepDist = Math.hypot(pos.x - this.rightJoystick.lastX, pos.y - this.rightJoystick.lastY);
          const speed = stepDist / dtSec;
          const totalDist = Math.hypot(pos.x - this.rightJoystick.startX, pos.y - this.rightJoystick.startY);

          this.rightJoystick.lastX = pos.x;
          this.rightJoystick.lastY = pos.y;
          this.rightJoystick.lastTime = now;

          if (speed >= 650 && totalDist >= 28 && Math.abs(this.sweptAngle) < Math.PI * 0.35) {
            rightDidFastFlick = true;
            rightDashAngle = Math.atan2(pos.y - this.rightJoystick.startY, pos.x - this.rightJoystick.startX);
          }
        }
      }
    });

    const handlePointerEnd = (e: PointerEvent) => {
      if (!this.leftJoystick || !this.rightJoystick) return;

      if (e.pointerId === this.leftJoystick.pointerId) {
        resetJoystick(this.leftJoystick);
        this.isLeftDown = false;

        if (this.chargeMode === 'attack' && this.attackStyle === 'thrust') {
          this.cancelCharge();
          this.triggerAttack(1, 'thrust');
        } else if (!this.didBothButtonsThisHold) {
          this.triggerJump();
        }
      } else if (e.pointerId === this.rightJoystick.pointerId) {
        resetJoystick(this.rightJoystick);
        this.isRightDown = false;

        if (this.chargeMode === 'attack' && this.attackStyle === 'thrust') {
          this.cancelCharge();
          this.triggerAttack(1, 'thrust');
        } else if (!this.didBothButtonsThisHold) {
          if (this.chargeMode === 'attack') {
            const direction = this.chargeDirection;
            this.cancelCharge();
            this.triggerAttack(direction, 'spin');
          } else if (this.chargeMode === 'defend') {
            this.cancelCharge();
            if (rightDidFastFlick) {
              this.triggerDefend('dash', rightDashAngle);
            } else {
              this.triggerDefend('parry');
            }
          }
        }
      }

      if (!this.isLeftDown && !this.isRightDown) {
        this.didBothButtonsThisHold = false;
      }
    };

    window.addEventListener('pointerup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);
  }

  private triggerJump(): void {
    this.localPlayer.jump();
    this.network.sendJump(this.localPlayer.sprite.rotation);
  }

  private triggerAttack(direction: 1 | -1 = 1, style: AttackStyle = 'spin'): void {
    if (!this.localPlayer.attack(undefined, direction, style)) return;
    this.network.sendAttack(this.localPlayer.sprite.rotation, direction, style);
  }

  private triggerDefend(style: DefendStyle = 'parry', directionAngle?: number): void {
    if (!this.localPlayer.defend(style, directionAngle)) return;
    this.network.sendDefend(directionAngle ?? this.localPlayer.sprite.rotation, style);
  }

  private resolveOfflineAttacks(): void {
    for (const attacker of this.players.values()) {
      if (!attacker.isAttacking) continue;

      for (const victim of this.players.values()) {
        if (victim === attacker || attacker.hitTargets.has(victim)) continue;
        if (!attacker.canHit(victim)) continue;

        attacker.hitTargets.add(victim);

        const relVx = attacker.vx - victim.vx;
        const relVy = attacker.vy - victim.vy;
        const relativeSpeed = Math.hypot(relVx, relVy);
        const rawDamage = Math.round(15 + relativeSpeed * 0.03);

        if (victim.isDefending) {
          const chipDamage = Math.max(1, Math.round(rawDamage * PHYSICS.defendDamageRatio));
          const counterDamage = Math.max(1, Math.round(rawDamage * PHYSICS.defendCounterRatio));

          victim.takeDamage(chipDamage);
          victim.vx *= PHYSICS.defendSpeedFactor;
          victim.vy *= PHYSICS.defendSpeedFactor;

          attacker.takeDamage(counterDamage);

          if (attacker === this.localPlayer || victim === this.localPlayer) {
            this.shakeIntensity = Math.max(this.shakeIntensity, Math.min(10, 4 + chipDamage * 0.15));
          }
          if (attacker === this.localPlayer) {
            this.spawnDamagePopup(
              victim.x,
              victim.y - victim.sprite.height * 0.5 - 18,
              chipDamage,
            );
          }
          if (victim === this.localPlayer) {
            this.spawnDamagePopup(
              attacker.x,
              attacker.y - attacker.sprite.height * 0.5 - 18,
              counterDamage,
            );
          }
          continue;
        }

        const damage = rawDamage;
        victim.takeDamage(damage);

        const dx = victim.x - attacker.x;
        const dy = victim.y - attacker.y;
        const dist = Math.hypot(dx, dy) || 1;
        victim.vx += (dx / dist) * 500;
        victim.vy += (dy / dist) * 500 - 200;
        victim.isGrounded = false;

        if (attacker === this.localPlayer || victim === this.localPlayer) {
          this.shakeIntensity = Math.max(this.shakeIntensity, Math.min(14, 6 + damage * 0.15));
        }

        if (attacker === this.localPlayer) {
          this.spawnDamagePopup(
            victim.x,
            victim.y - victim.sprite.height * 0.5 - 18,
            damage,
          );
        }
      }
    }
  }

  private spawnDamagePopup(x: number, y: number, damage: number): void {
    const text = new Text({
      text: `-${damage}`,
      style: {
        fill: 0xe0af68,
        fontFamily: 'monospace',
        fontSize: 18,
        fontWeight: 'bold',
        stroke: { color: 0x1a1b26, width: 3 },
      },
    });
    text.anchor.set(0.5);
    text.position.set(x, y);
    this.world.addChild(text);

    this.damagePopups.push({ text, timer: 0.65, duration: 0.65 });
  }

  private updateDamagePopups(dt: number): void {
    for (let i = this.damagePopups.length - 1; i >= 0; i--) {
      const popup = this.damagePopups[i];
      popup.timer -= dt;
      popup.text.y -= 45 * dt;
      popup.text.alpha = Math.max(0, popup.timer / popup.duration);

      if (popup.timer <= 0) {
        popup.text.destroy();
        this.damagePopups.splice(i, 1);
      }
    }
  }

  private centerWorld(): void {
    this.cameraX = this.app.screen.width * 0.5;
    this.cameraY = this.app.screen.height * 0.5;
    this.world.position.set(this.cameraX, this.cameraY);
  }

  private updateCamera(dt: number): void {
    const minZoom = this.isMobile ? 0.45 : 0.65;
    const maxZoom = this.isMobile ? 0.72 : 1.0;
    const speedFactor = Math.min(this.localPlayer.speed / 1600, 1);
    const targetZoom = maxZoom - (maxZoom - minZoom) * speedFactor;

    const zoomT = 1 - Math.exp(-2 * dt);
    const nextZoom = this.world.scale.x + (targetZoom - this.world.scale.x) * zoomT;
    this.world.scale.set(nextZoom);

    const targetX = this.app.screen.width * 0.5 - this.localPlayer.x * nextZoom;
    const targetY = this.app.screen.height * 0.5 - this.localPlayer.y * nextZoom;

    const smoothness = 8;
    const t = 1 - Math.exp(-smoothness * dt);

    this.cameraX += (targetX - this.cameraX) * t;
    this.cameraY += (targetY - this.cameraY) * t;

    let shakeX = 0;
    let shakeY = 0;
    if (this.shakeIntensity > 0) {
      shakeX = (Math.random() * 2 - 1) * this.shakeIntensity;
      shakeY = (Math.random() * 2 - 1) * this.shakeIntensity;
      this.shakeIntensity = Math.max(0, this.shakeIntensity - dt * 35);
    }

    this.world.x = this.cameraX + shakeX;
    this.world.y = this.cameraY + shakeY;
  }

  private update(ticker: Ticker): void {
    const dt = Math.min(ticker.deltaMS / 1000, 0.05);

    for (const character of this.players.values()) {
      character.update(dt, this.arenaBounds);
    }

    if (this.chargeMode) {
      this.chargeTimer -= dt;
      if (this.chargeTimer <= 0) {
        this.cancelCharge();
      } else {
        this.updateChargeIndicator();
      }
    }

    if (!this.network.isConnected) {
      this.resolveOfflineAttacks();
    }

    // Always resolve local body-to-body collisions immediately for snappy feel
    const list = Array.from(this.players.values());
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        Character.resolveCollision(list[i], list[j]);
      }
    }

    this.updateDamagePopups(dt);
    this.updateCamera(dt);
    this.updateMinimap();

    this.healthBarFill.scale.x = this.localPlayer.healthRatio;
    this.staminaBarFill.scale.x = this.localPlayer.staminaRatio;
  }
}
