import './style.css';
import { Game } from './game/Game';

async function bootstrap(): Promise<void> {
  const root = document.querySelector<HTMLElement>('#app');
  if (!root) {
    throw new Error('Root element #app not found');
  }

  const game = new Game();
  await game.init(root);
}

bootstrap().catch((err) => {
  console.error('Failed to start game:', err);
});
