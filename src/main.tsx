import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { loadSession } from './lib/auth';
import { isAccountDeleted, isSigningOut, pendingWipes } from './lib/session';
import { preloadLaunchData } from './lib/store';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';

// A guest's data starts loading now, while React renders, rather than once the app asks for it
// (the same session the app opens with, see App's initial state).
const saved = loadSession();
if (saved?.provider === 'guest' && !isSigningOut(saved.id) && !isAccountDeleted(saved.id) && !pendingWipes().includes(saved.id)) {
  preloadLaunchData(saved.id);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
