import type { AttackStyle, ClientMessage, DefendStyle, ServerMessage } from '../shared/protocol';

export interface NetworkHandlers {
  onConnect?: () => void;
  onDisconnect?: () => void;
  onMessage: (msg: ServerMessage) => void;
}

/**
 * Lightweight WebSocket client for sending player inputs and receiving server snapshots.
 */
export class NetworkClient {
  private ws: WebSocket | null = null;
  private lastAimSentAt = 0;

  public get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public connect(url: string, handlers: NetworkHandlers): void {
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener('open', () => handlers.onConnect?.());
    ws.addEventListener('close', () => {
      if (this.ws === ws) this.ws = null;
      handlers.onDisconnect?.();
    });
    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as ServerMessage;
        handlers.onMessage(msg);
      } catch {
        // Ignore malformed messages
      }
    });
  }

  public sendAim(rotation: number): void {
    const now = performance.now();
    if (now - this.lastAimSentAt < 33) return; // ~30 Hz cap
    this.lastAimSentAt = now;
    this.send({ type: 'aim', rotation });
  }

  public sendJump(rotation: number): void {
    this.send({ type: 'jump', rotation });
  }

  public sendAttack(rotation: number, direction: 1 | -1, style: AttackStyle = 'spin'): void {
    this.send({ type: 'attack', rotation, direction, style });
  }

  public sendDefend(rotation: number, style: DefendStyle = 'parry'): void {
    this.send({ type: 'defend', rotation, style });
  }

  private send(msg: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
