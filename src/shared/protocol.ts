export type CharacterStateType = 'idle' | 'jump' | 'attack' | 'defend';
export type AttackStyle = 'spin' | 'thrust';
export type DefendStyle = 'parry' | 'dash';

export interface ArenaBounds {
  left: number;
  right: number;
  top: number;
  groundY: number;
}

export const ARENA_BOUNDS: ArenaBounds = {
  left: -5000,
  right: 5000,
  top: -8000,
  groundY: 0,
};

export const PHYSICS = {
  gravity: 200,
  jumpSpeed: 850,
  jumpCost: 50,
  attackCost: 70,
  attackDuration: 0.5,
  thrustCost: 55,
  thrustDuration: 0.3,
  thrustSpeed: 950,
  thrustReach: 180,
  defendCost: 50,
  defendDuration: 0.2,
  defendDamageRatio: 0.3,
  defendCounterRatio: 0.25,
  defendSpeedFactor: 0.5,
  dashCost: 20,
  dashSpeed: 750,
  dashDuration: 0.16,
  maxStamina: 100,
  maxHealth: 100,
  staminaRegenRate: 100 / 3,
  bodyWidth: 80,
  bodyHeight: 60,
  hitboxMargin: 200,
} as const;

export interface PlayerSnapshot {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  rotation: number;
  state: CharacterStateType;
  health: number;
  stamina: number;
  isGrounded: boolean;
}

export type ClientMessage =
  | { type: 'aim'; rotation: number }
  | { type: 'jump'; rotation: number }
  | { type: 'attack'; rotation: number; direction: 1 | -1; style: AttackStyle }
  | { type: 'defend'; rotation: number; style: DefendStyle };

export type ServerMessage =
  | { type: 'welcome'; id: string; players: PlayerSnapshot[] }
  | { type: 'player_joined'; player: PlayerSnapshot }
  | { type: 'player_left'; id: string }
  | { type: 'snapshot'; players: PlayerSnapshot[] }
  | { type: 'attack'; id: string; direction: 1 | -1; rotation: number; style: AttackStyle }
  | { type: 'defend'; id: string; rotation: number; style: DefendStyle }
  | { type: 'collision'; players: [PlayerSnapshot, PlayerSnapshot] }
  | { type: 'hit'; attackerId: string; victimId: string; damage: number; vx: number; vy: number };
