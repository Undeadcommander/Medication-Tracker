// Dialogs and the add/edit form are loaded on demand: none is needed to open the app, and together
// they're a good part of its code. preloadDialogs fetches them once the app is idle, so opening one
// doesn't wait for anything.
//
// Not React.lazy: a lazy component that's already loaded still goes through Suspense, which holds
// it back (React throttles revealing it), and a failed load would throw with nothing to catch it.
// Here a loaded dialog renders at once, and one that can't load says so, with a way to try again.
import { useEffect, useState, type ComponentType } from 'react';
import { Modal } from './Modal';

/** Props every dialog here takes; `inline` is the locked account's unlock form, shown in the page. */
interface Shared {
  inline?: boolean;
  onClose?: () => void;
}

function LoadFailed({ inline, onClose, onRetry }: Shared & { onRetry: () => void }) {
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
  return (
    <Modal
      title="Couldn't load"
      onClose={close}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={close}>
            Close
          </button>
          {retry}
        </>
      }
    >
      <p className="muted" role="alert">
        {text}
      </p>
    </Modal>
  );
}

export function onDemand<P extends object>(load: () => Promise<ComponentType<P>>) {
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
    // Loading: a dialog shows up a moment later; the unlock form has a place in the page meanwhile.
    return inline ? (
      <section className="empty card" role="status" aria-label="Loading">
        <span className="spinner" aria-hidden />
      </section>
    ) : null;
  }
  return [OnDemand, preload] as const;
}

export const [MedForm, preloadMedForm] = onDemand(() => import('./MedForm').then((m) => m.MedForm));
export const [MedDetail, preloadMedDetail] = onDemand(() => import('./MedDetail').then((m) => m.MedDetail));
export const [NotificationSettings, preloadNotificationSettings] = onDemand(() =>
  import('./NotificationSettings').then((m) => m.NotificationSettings),
);
export const [ExportImportDialog, preloadExportImportDialog] = onDemand(() =>
  import('./ExportImportDialog').then((m) => m.ExportImportDialog),
);
export const [SyncEncryptionDialog, preloadSyncEncryptionDialog] = onDemand(() =>
  import('./SyncEncryptionDialog').then((m) => m.SyncEncryptionDialog),
);
export const [SignOutDialog, preloadSignOutDialog] = onDemand(() => import('./SignOutDialog').then((m) => m.SignOutDialog));
export const [DeleteAccountDialog, preloadDeleteAccountDialog] = onDemand(() =>
  import('./DeleteAccountDialog').then((m) => m.DeleteAccountDialog),
);

/** Fetch every dialog's code, most used first (one that fails is tried again when it's opened). */
export function preloadDialogs(): void {
  for (const preload of [
    preloadMedDetail,
    preloadMedForm,
    preloadNotificationSettings,
    preloadSyncEncryptionDialog,
    preloadSignOutDialog,
    preloadExportImportDialog,
    preloadDeleteAccountDialog,
  ]) {
    preload().catch(() => {});
  }
}
