import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// antes das telas: no app do Android, `getDisplayMedia` passa a existir (as telas conferem ao carregar)
import './lib/androidScreen.js';
import App from './App.jsx';
import WindowFrame from './components/WindowFrame.jsx';
import { isTauri } from './lib/env.js';
import { watchViewport } from './lib/layout.js';
import { initPwa } from './lib/pwa.js';
import { unlockAudio } from './lib/sounds.js';
import { unlockSoundboard, setSoundboardOutput } from './lib/soundboard.js';
import { openFromUrl, initBackNavigation, setMyActivity, useStore, connRegistry } from './store.js';
import { initAndroid } from './lib/android.js';
import { initCar } from './lib/car.js';
import { networkChanged } from './lib/realtime.js';
import { watchActivity, setCustomPrograms } from './lib/activity.js';
import { setGameOverlay, setOverlayBlocked } from './lib/gameOverlay.js';
import { watchForUpdates } from './lib/update.js';
import { onNotificationClick } from './lib/background.js';
import { watchSystemBars } from './lib/systemBars.js';
import { initExternalLinks } from './lib/externalLinks.js';
// Cascadia Mono (Configurações → Formatação de texto): só baixa quando é a fonte escolhida e não está no aparelho.
import '@fontsource-variable/cascadia-mono/wght.css';
import '@fontsource-variable/cascadia-mono/wght-italic.css';
import './styles.css';

// App desktop: título e botões da janela por cima da cena do topo (a janela não tem a moldura do Windows).
// `?frame` mostra a barra no navegador durante o desenvolvimento.
if (isTauri || (import.meta.env.DEV && new URLSearchParams(location.search).has('frame'))) {
  document.documentElement.classList.add('framed');
  const frame = document.createElement('div');
  frame.id = 'frame';
  document.body.prepend(frame);
  createRoot(frame).render(<WindowFrame />);
}

// Celular e tablet: altura visível (teclado), atributos de layout/toque e o app instalado (PWA).
watchViewport();
initPwa({ onOpen: openFromUrl });
// Celular: barras do sistema (horas e navegação) na cor das bordas do app.
watchSystemBars();
// App do Windows: links abrem no navegador padrão.
initExternalLinks();
initBackNavigation();
onNotificationClick(openFromUrl);
// App do Android: notificações, chamada em segundo plano e o botão "Sair da chamada".
initAndroid({ connRegistry, openFromUrl, useStore, networkChanged });
// App do Android no carro (Android Auto): conversas, ligações, assistente e "Dirigindo …" no status.
initCar({ connRegistry, useStore, setMyActivity });
// App do Windows: o jogo em foco vai para o status ("Jogando …").
setCustomPrograms(useStore.getState().prefs.customGames);
watchActivity(setMyActivity);
// App do Windows: sobreposição com a chamada e a música por cima do jogo (se a pessoa ligou).
setGameOverlay(useStore.getState().prefs.gameOverlay === true, useStore.getState().prefs.gameOverlayCorner);
setOverlayBlocked(useStore.getState().prefs.overlayBlocked);
// Versão nova com o app aberto: a faixa "Nova versão disponível" (Windows, PWA e navegador).
watchForUpdates();
// O iPhone só libera áudio dentro de um toque: o primeiro toque deixa os sons de aviso prontos.
window.addEventListener('pointerdown', unlockAudio, { once: true, capture: true });
window.addEventListener('pointerdown', unlockSoundboard, { once: true, capture: true });
setSoundboardOutput(useStore.getState().prefs.devices?.output);

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
