// "Dosely is moving" notice for the old GitHub Pages site. Built in only when VITE_MIGRATE_TO is set in
// that site's build (README → "The old address"), loaded after startup (main.tsx) in its own small React root, so it
// never touches the app's tree or its first paint. Dismissing it is remembered on this device.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './MigrationBanner.css';

export const MIGRATION_DISMISSED_KEY = 'medtracker.moveNoticeDismissed';

/** The new site's address, or null when there's nothing to announce (unset, invalid, or already there). */
export function migrationTarget(value: string | undefined, here: string = location.href): URL | null {
  if (!value) return null;
  try {
    const target = new URL(value);
    if (target.protocol !== 'https:' || target.origin === new URL(here).origin) return null;
    return target;
  } catch {
    return null;
  }
}

function isDismissed(): boolean {
  try {
    return localStorage.getItem(MIGRATION_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function MigrationBanner({ target, onDismiss }: { target: URL; onDismiss: () => void }) {
  const [open, setOpen] = useState(false);
  const host = target.host;
  return (
    <aside className="move-banner card" aria-labelledby="move-banner-title">
      <div className="move-banner-head">
        <p id="move-banner-title">
          <strong>Dosely is moving to {host}.</strong> Your account and synced data come with you. This address will be retired
          soon.
        </p>
        <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="Dismiss" onClick={onDismiss}>
          ✕
        </button>
      </div>
      {open && (
        <ol className="move-banner-steps" id="move-banner-steps">
          <li>
            <strong>Here first:</strong> let Dosely finish syncing, and make sure you know your sync passphrase or have your recovery key
            (account menu → 🔑 Cloud encryption). Not signed in? Export a backup (account menu → 🔐 Export / import data) to import on the
            new site.
          </li>
          <li>
            <strong>Open {host}.</strong> On iPhone or iPad, open it in Safari, tap Share → Add to Home Screen, then sign in from the new
            icon.
          </li>
          <li>
            <strong>Reminders:</strong> turn on notifications on the new site, then turn them off here (account menu → 🔔 Notification
            settings) so they don't arrive twice.
          </li>
        </ol>
      )}
      <div className="move-banner-actions">
        <a className="btn btn-primary btn-sm" href={target.href} target="_blank" rel="noopener noreferrer">
          Open {host}
        </a>
        <button type="button" className="btn btn-ghost btn-sm" aria-expanded={open} aria-controls="move-banner-steps" onClick={() => setOpen(!open)}>
          {open ? 'Hide steps' : 'How to move'}
        </button>
      </div>
    </aside>
  );
}

/** Shows the notice unless this device dismissed it, or this already is the new site. */
export function mountMigrationBanner(value: string | undefined): void {
  const target = migrationTarget(value);
  if (!target || isDismissed()) return;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const dismiss = () => {
    try {
      localStorage.setItem(MIGRATION_DISMISSED_KEY, '1');
    } catch {
      /* private mode: it just shows again next time */
    }
    root.unmount();
    host.remove();
  };
  root.render(<MigrationBanner target={target} onDismiss={dismiss} />);
}
