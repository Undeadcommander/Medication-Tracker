// Dialogs and the add/edit form are loaded on demand: none is needed to open the app, and together
// they're a good part of its code. preloadDialogs fetches them once the app is idle, so opening one
// doesn't wait for anything.
//
// Not React.lazy: a lazy component that's already loaded still goes through Suspense, which holds
// it back (React throttles revealing it), and a failed load would throw with nothing to catch it.
// Here a loaded dialog renders at once, and one that can't load says so, with a way to try again.
import { animatesOut } from '../lib/leave';
import { Icon } from './Icon';
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';

/** Props every dialog here takes; `inline` is the locked account's unlock form, shown in the page. */
interface Shared {
  inline?: boolean;
  onClose?: () => void;
}

function LoadFailed({ inline, onClose, onRetry }: Shared & { onRetry: () => void }) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    if (inline) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && latest.current?.();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [inline]);
  const text = "Dosely couldn't load this. Check your connection and try again.";
  const retry = (
    <button type="button" className="btn btn-primary" onClick={onRetry}>
      Try again
    </button>
  );
  if (inline) {
    return (
      <section className="empty card" role="alert">
        <h2>Couldn't load</h2>
        <p className="muted">{text}</p>
        {retry}
      </section>
    );
  }
  const close = onClose ?? (() => {});
  // Lightweight modal fallback without importing Modal.tsx into the initial startup bundle.
  return (
    <div ref={animatesOut} className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Couldn't load">
        <header className="modal-header">
          <h2>Couldn't load</h2>
          <button type="button" className="btn btn-icon btn-ghost" aria-label="Close" onClick={close}>
            <Icon name="x" />
          </button>
        </header>
        <div className="modal-body">
          <p className="muted" role="alert">
            {text}
          </p>
        </div>
        <footer className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={close}>
            Close
          </button>
          {retry}
        </footer>
      </div>
    </div>
  );
}

export function onDemand<P extends object>(load: () => Promise<ComponentType<P>>, loadingFallback?: () => ReactNode) {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  /** Load the dialog's code (once; again after a failure). */
  const preload = () =>
    (pending ??= load().then(
      (c) => (loaded = c),
      (e: unknown) => {
        pending = undefined;
        throw e;
      },
    ));

  function OnDemand(props: P) {
    // Fixed once found, so an open dialog is never remounted (which would lose its state).
    const [Comp, setComp] = useState<ComponentType<P> | undefined>(() => loaded);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
      if (Comp) return;
      let live = true;
      preload().then(
        (c) => live && setComp(() => c),
        () => live && setFailed(true),
      );
      return () => {
        live = false;
      };
    }, [Comp, attempt]);

    if (Comp) return <Comp {...props} />;
    const { inline, onClose } = props as Shared;
    if (failed) {
      return (
        <LoadFailed
          inline={inline}
          onClose={onClose}
          onRetry={() => {
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
        />
      );
    }
    // Loading: a dialog shows up a moment later; full-page/inline views keep a spinner visible.
    if (loadingFallback) return loadingFallback();
    return inline ? (
      <section className="empty card" role="status" aria-label="Loading">
        <span className="spinner" aria-hidden />
      </section>
    ) : null;
  }
  return [OnDemand, preload] as const;
}

export const [SignInScreen, preloadSignInScreen] = onDemand(
  () => import('./SignInScreen').then((m) => m.SignInScreen),
  () => (
    <main className="signin">
      <div className="signin-card card" role="status" aria-label="Loading">
        <span className="spinner" aria-hidden />
      </div>
    </main>
  ),
);
function loadingPane() {
  return (
    <section className="pane-loading card" role="status" aria-label="Loading">
      <span className="spinner" aria-hidden />
    </section>
  );
}

export const [MedForm, preloadMedForm] = onDemand(() => import('./MedForm').then((m) => m.MedForm), loadingPane);
export const [MedDetail, preloadMedDetail] = onDemand(() => import('./MedDetail').then((m) => m.MedDetail), loadingPane);
export const [NotificationSettings, preloadNotificationSettings] = onDemand(() =>
  import('./NotificationSettings').then((m) => m.NotificationSettings),
  loadingPane,
);
export const [ExportImportDialog, preloadExportImportDialog] = onDemand(() =>
  import('./ExportImportDialog').then((m) => m.ExportImportDialog),
  loadingPane,
);
export const [SyncEncryptionDialog, preloadSyncEncryptionDialog] = onDemand(() =>
  import('./SyncEncryptionDialog').then((m) => m.SyncEncryptionDialog),
  loadingPane,
);
export const [SignOutDialog, preloadSignOutDialog] = onDemand(() => import('./SignOutDialog').then((m) => m.SignOutDialog));
export const [DeleteAccountDialog, preloadDeleteAccountDialog] = onDemand(() =>
  import('./DeleteAccountDialog').then((m) => m.DeleteAccountDialog),
);

/**
 * Warm the two most common dialogs when the device has spare CPU/RAM. All dialog chunks are
 * already precached on disk by the service worker, so we avoid compiling all 7 dialogs into V8
 * heap on low-memory devices or immediately after launch.
 */
export function preloadDialogs(): void {
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } }) : null;
  if (nav?.connection?.saveData) return;
  if (typeof nav?.deviceMemory === 'number' && nav.deviceMemory <= 2) return;
  for (const preload of [preloadMedDetail, preloadMedForm]) {
    preload().catch(() => {});
  }
}
