import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {preloadAutosavedProject} from './project';
import './index.css';

// The autosave lives in IndexedDB (asynchronous), while App seeds its state
// synchronously from it at module load. Load it first, then import App.
// preloadAutosavedProject never rejects; it falls back to localStorage.
async function start() {
  await preloadAutosavedProject();
  const {default: App} = await import('./App.tsx');
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
