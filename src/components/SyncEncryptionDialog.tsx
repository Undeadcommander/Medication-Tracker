import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { describeKeyError, type PreparedKeyChange, type SyncHandle, type SyncStatus } from '../lib/sync';
import { looksLikeRecoveryKey, MIN_SYNC_PASSPHRASE_LENGTH, SyncCryptoError } from '../lib/syncCrypto';
import { Alert, Icon } from './Icon';
import { Pane } from './Pane';
import { CopyButton, PassphraseFields, usePassphrasePair } from './PassphraseFields';
import './ExportImportDialog.css';

interface Props {
  status: SyncStatus | null;
  controls: SyncHandle | null;
  onClose: () => void;
  /**
   * Shown in the page instead of as a dialog, and can't be dismissed: the account is locked, so
   * this is all there is until it's unlocked (or set up again).
   */
  inline?: boolean;
  /** Inline: unlocked (or set up). `next` is what to show next, as a dialog (see initialView). */
  onUnlocked?: (next: 'recovered' | 'setup-done' | null) => void;
  /** Open on this (after unlocking inline). */
  initialView?: 'recovered' | 'setup-done';
}

// ---------------------------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------------------------

const PASSPHRASE_HINT = "You'll need it to unlock Dosely on a new device.";

function printRecoveryKey(key: string) {
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0';
  frame.setAttribute('aria-hidden', 'true');
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  doc.open();
  doc.write('<!doctype html><title>Dosely recovery key</title>');
  doc.close();
  const h = doc.createElement('h1');
  h.textContent = 'Dosely recovery key';
  const k = doc.createElement('p');
  k.textContent = key;
  k.style.cssText = 'font:600 22px ui-monospace,Menlo,Consolas,monospace;letter-spacing:1px';
  const note = doc.createElement('p');
  note.textContent =
    'This key unlocks your encrypted Dosely cloud sync if you forget your sync passphrase. Keep it somewhere safe and private.';
  doc.body.append(h, k, note);
  frame.contentWindow?.focus();
  frame.contentWindow?.print();
  setTimeout(() => frame.remove(), 60_000);
}

function downloadRecoveryKey(key: string) {
  const text = `Dosely recovery key\n\n${key}\n\nThis key unlocks your encrypted Dosely cloud sync if you forget your sync passphrase.\nKeep it somewhere safe and private.\n`;
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'dosely-recovery-key.txt';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function RecoveryKeyCard({ recoveryKey }: { recoveryKey: string }) {
  return (
    <div className="enc-recovery" role="group" aria-label="Recovery key">
      <code className="enc-recovery-key">{recoveryKey}</code>
      <div className="enc-actions">
        <CopyButton text={recoveryKey} />
        <button type="button" className="btn btn-sm" onClick={() => downloadRecoveryKey(recoveryKey)}>
          Download
        </button>
        <button type="button" className="btn btn-sm" onClick={() => printRecoveryKey(recoveryKey)}>
          Print
        </button>
      </div>
    </div>
  );
}

function ErrorAlert({ error }: { error: string | null }) {
  return error ? (
    <Alert kind="error" role="alert">
      {error}
    </Alert>
  ) : null;
}

// ---------------------------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------------------------

type View =
  | { kind: 'main' }
  | { kind: 'change' }
  | { kind: 'setup-key'; prepared: PreparedKeyChange }
  | { kind: 'setup-done' }
  | { kind: 'recovered' }
  | { kind: 'show-key'; recoveryKey: string }
  | { kind: 'new-key'; prepared: PreparedKeyChange }
  | { kind: 'reset' }
  | { kind: 'reset-key'; prepared: PreparedKeyChange };

export function SyncEncryptionDialog({ status, controls, onClose, inline = false, onUnlocked, initialView }: Props) {
  const id = useId();
  const [view, setView] = useState<View>({ kind: initialView ?? 'main' });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [secret, setSecret] = useState('');
  const [secretShow, setSecretShow] = useState(false);
  const [useRecovery, setUseRecovery] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  const [resetText, setResetText] = useState('');
  const newPass = usePassphrasePair(MIN_SYNC_PASSPHRASE_LENGTH);

  const lock = status?.lock ?? 'checking';
  const opRef = useRef(0);
  useEffect(
    () => () => {
      opRef.current += 1;
    },
    [],
  );
  const go = (v: View) => {
    opRef.current += 1;
    setView(v);
    setConfirmForget(false);
    setError(null);
    setSaved(false);
  };
  const close = () => {
    if (busy) return;
    opRef.current += 1;
    onClose();
  };

  const back = () => {
    if (busy) return;
    newPass.clear();
    setResetText('');
    go({ kind: 'main' });
  };

  async function run<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
    if (!controls || busy) return undefined;
    const token = ++opRef.current;
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const result = await fn();
      if (opRef.current !== token) return undefined;
      return result;
    } catch (e) {
      if (opRef.current === token) setError(describeKeyError(e));
      return undefined;
    } finally {
      if (opRef.current === token) setBusy(null);
    }
  }

  // ---- actions ----
  const onSetup = async (e: FormEvent) => {
    e.preventDefault();
    if (!newPass.valid) return;
    const prepared = await run('Creating your keys…', () => controls!.prepareSetup(newPass.pass));
    if (prepared) {
      newPass.clear();
      go({ kind: 'setup-key', prepared });
    }
  };

  const onFinish = async (prepared: PreparedKeyChange, next: View, message?: string) => {
    if (!saved) return;
    const ok = await run('Saving…', async () => {
      await prepared.finish();
      return true;
    });
    if (ok) {
      go(next);
      if (message) setNotice(message);
      if (next.kind === 'setup-done') onUnlocked?.('setup-done');
    }
  };

  const onUnlock = async (e: FormEvent) => {
    e.preventDefault();
    if (!secret) return;
    const unlock = async (): Promise<'recovery' | 'passphrase'> => {
      if (useRecovery) {
        await controls!.unlock(secret, 'recovery');
        return 'recovery';
      }
      if (looksLikeRecoveryKey(secret)) {
        // Pasted a recovery key into the passphrase field? Try that first, then as a passphrase.
        try {
          await controls!.unlock(secret, 'recovery');
          return 'recovery';
        } catch (err) {
          if (!(err instanceof SyncCryptoError) || !['invalid-recovery-key', 'wrong-recovery-key'].includes(err.code)) throw err;
        }
      }
      await controls!.unlock(secret, 'passphrase');
      return 'passphrase';
    };
    const kind = await run('Unlocking…', async () => {
      const k = await unlock();
      // Unlocked: the app is told even if this dialog has gone meanwhile (shown inline, it goes
      // once the account is unlocked), so it can still ask for a new passphrase after a recovery.
      onUnlocked?.(k === 'recovery' ? 'recovered' : null);
      return k;
    });
    if (kind) {
      setSecret('');
      if (kind === 'recovery') go({ kind: 'recovered' });
      else if (!inline) onClose();
    }
  };

  const onChangePass = async (e: FormEvent) => {
    e.preventDefault();
    if (!newPass.valid) return;
    const ok = await run('Changing passphrase…', async () => {
      await controls!.changePassphrase(newPass.pass);
      return true;
    });
    if (ok) {
      newPass.clear();
      go({ kind: 'main' });
      setNotice('Passphrase changed. Use the new one to unlock other devices. Devices that are already unlocked stay unlocked.');
    }
  };

  const onShowKey = async () => {
    const recoveryKey = await run('Loading…', () => controls!.getRecoveryKey());
    if (recoveryKey) go({ kind: 'show-key', recoveryKey });
  };

  const onNewKey = async () => {
    const prepared = await run('Creating a new recovery key…', () => controls!.prepareNewRecoveryKey());
    if (prepared) go({ kind: 'new-key', prepared });
  };

  const onForget = async () => {
    const ok = await run('Forgetting…', async () => {
      await controls!.forgetKey();
      return true;
    });
    if (ok) {
      setConfirmForget(false);
      onClose();
    }
  };

  const onReset = async (e: FormEvent) => {
    e.preventDefault();
    if (!newPass.valid || resetText.trim().toUpperCase() !== 'RESET') return;
    const prepared = await run('Creating new keys…', () => controls!.prepareReset(newPass.pass));
    if (prepared) {
      newPass.clear();
      setResetText('');
      go({ kind: 'reset-key', prepared });
    }
  };

  // ---- render ----
  const formId = `${id}-form`;
  let title = 'Cloud encryption';
  let body: ReactNode;
  let footer: ReactNode;
  /** Inline, there's nothing to go back to: the account stays locked until it's unlocked. */
  const notNow = inline ? null : (
    <button type="button" className="btn" onClick={close} disabled={!!busy}>
      Not now
    </button>
  );
  const busyNote = busy && (
    <div className="sync-note" role="status">
      <span className="spinner" aria-hidden />
      {busy}
    </div>
  );

  const saveConfirm = (
    <label className="enc-check">
      <input className="visually-hidden" type="checkbox" checked={saved} disabled={!!busy} onChange={(e) => setSaved(e.target.checked)} />
      <span className="enc-check-box"><Icon name="check" size={16} weight={3} /></span>
      <span>I've saved my recovery key somewhere safe.</span>
    </label>
  );

  if (view.kind === 'setup-key' || view.kind === 'new-key' || view.kind === 'reset-key') {
    title = view.kind === 'new-key' ? 'Your new recovery key' : 'Save your recovery key';
    body = (
      <div className="ei-panel">
        <p className="ei-lead">
          If you ever forget your sync passphrase, this recovery key is the only other way to unlock your synced data.
          Print it, write it down, or keep it in a password manager, separate from your passphrase.
          {view.kind === 'new-key' && ' Your old recovery key stops working once you save this one.'}
        </p>
        <RecoveryKeyCard recoveryKey={view.prepared.recoveryKey} />
        {saveConfirm}
        {busyNote}
        <ErrorAlert error={error} />
      </div>
    );
    const prepared = view.prepared;
    footer = (
      <>
        <button type="button" className="btn" onClick={back} disabled={!!busy}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!saved || !!busy}
          onClick={() =>
            view.kind === 'new-key'
              ? onFinish(prepared, { kind: 'main' }, 'New recovery key saved. The old one no longer works.')
              : onFinish(prepared, { kind: 'setup-done' })
          }
        >
          {view.kind === 'new-key' ? 'Save new recovery key' : 'Turn on encrypted sync'}
        </button>
      </>
    );
  } else if (view.kind === 'setup-done') {
    title = 'Encrypted sync is on';
    body = (
      <div className="ei-panel">
        <Alert kind="success" role="status">
          Your medications and dose history are now encrypted on this device before they're uploaded.
        </Alert>
        <p className="ei-lead">
          On your other devices, sign in with the same Google account and enter your sync passphrase (or recovery key)
          once. Each device remembers its key until you sign out.
        </p>
      </div>
    );
    footer = (
      <button type="button" className="btn btn-primary" onClick={close}>
        Done
      </button>
    );
  } else if (view.kind === 'show-key') {
    title = 'Your recovery key';
    body = (
      <div className="ei-panel">
        <p className="ei-lead">Keep this somewhere safe and private. Anyone with it (and your Google account) can read your synced data.</p>
        <RecoveryKeyCard recoveryKey={view.recoveryKey} />
      </div>
    );
  } else if (view.kind === 'recovered' || view.kind === 'change') {
    const recovered = view.kind === 'recovered';
    title = recovered ? 'Unlocked with your recovery key' : 'Change sync passphrase';
    body = (
      <div className="ei-panel">
        {recovered && (
          <>
            <Alert kind="success" role="status">This device is unlocked and syncing.</Alert>
            <p className="ei-lead">If you've forgotten your sync passphrase, set a new one now.</p>
          </>
        )}
        <form id={formId} className="ei-form" onSubmit={onChangePass} autoComplete="off">
          <PassphraseFields p={newPass} label="New sync passphrase" hint={PASSPHRASE_HINT} />
        </form>
        {busyNote}
        <ErrorAlert error={error} />
      </div>
    );
    footer = (
      <>
        <button type="button" className="btn" onClick={recovered ? close : back} disabled={!!busy}>
          {recovered ? 'Not now' : 'Cancel'}
        </button>
        <button type="submit" form={formId} className="btn btn-primary" disabled={!newPass.valid || !!busy}>
          {recovered ? 'Set new passphrase' : 'Change passphrase'}
        </button>
      </>
    );
  } else if (view.kind === 'reset') {
    title = 'Start over with new keys';
    body = (
      <div className="ei-panel">
        <Alert kind="warning" role="status">
          This deletes the encrypted copy in the cloud and uploads this device's data with new keys. Anything that exists
          only on another device, or only in the cloud, is lost. Other devices will need the new passphrase.
        </Alert>
        <form id={formId} className="ei-form" onSubmit={onReset} autoComplete="off">
          <PassphraseFields p={newPass} label="New sync passphrase" hint={PASSPHRASE_HINT} />
          <div className="field">
            <label htmlFor={`${id}-reset`}>Type RESET to confirm</label>
            <input
              id={`${id}-reset`}
              className="input"
              value={resetText}
              onChange={(e) => setResetText(e.target.value)}
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
        </form>
        {busyNote}
        <ErrorAlert error={error} />
      </div>
    );
    footer = (
      <>
        <button type="button" className="btn" onClick={back} disabled={!!busy}>
          Cancel
        </button>
        <button
          type="submit"
          form={formId}
          className="btn btn-danger"
          disabled={!newPass.valid || resetText.trim().toUpperCase() !== 'RESET' || !!busy}
        >
          Delete cloud copy and start over
        </button>
      </>
    );
  } else if (lock === 'checking') {
    body = (
      <div className="ei-panel">
        {status?.state === 'error' ? (
          <Alert kind="error" role="alert">
            {status.message}
          </Alert>
        ) : (
          <p className="ei-lead">Loading this account's encryption settings… This needs an internet connection the first time.</p>
        )}
      </div>
    );
  } else if (lock === 'needs-setup') {
    title = 'Turn on encrypted sync';
    body = (
      <div className="ei-panel">
        {inline && (
          <Alert kind="warning" role="status">
            This account used end-to-end encryption, but its encryption settings are missing from the cloud. Set up
            encryption again to open your data on this device.
          </Alert>
        )}
        <p className="ei-lead">
          Dosely encrypts your medications and dose history on this device before syncing them, so only you can read
          them. You'll enter your sync passphrase once on each new device.
        </p>
        <form id={formId} className="ei-form" onSubmit={onSetup} autoComplete="off">
          <PassphraseFields p={newPass} label="Choose a sync passphrase" hint={PASSPHRASE_HINT} />
        </form>
        <p className="field-hint">
          Until you do this, your data stays on this device only. If you lose both the passphrase and the recovery key
          you'll get next, the cloud copy can't be recovered (data on your devices is kept).
        </p>
        {busyNote}
        <ErrorAlert error={error} />
      </div>
    );
    footer = (
      <>
        {notNow}
        <button type="submit" form={formId} className="btn btn-primary" disabled={!newPass.valid || !!busy}>
          Continue
        </button>
      </>
    );
  } else if (lock === 'locked') {
    title = 'Unlock cloud sync';
    body = (
      <div className="ei-panel">
        {status?.warning && (
          <Alert kind="warning" role="status">
            {status.warning}
          </Alert>
        )}
        <p className="ei-lead">
          Your data is end-to-end encrypted, so it stays locked on this device until you enter your sync passphrase.
          After that it stays unlocked until you sign out or forget the key here.
        </p>
        <form id={formId} className="ei-form enc-unlock" onSubmit={onUnlock} autoComplete="off">
          <div className="field">
            <label htmlFor={`${id}-secret`}>{useRecovery ? 'Recovery key' : 'Sync passphrase'}</label>
            <div className={useRecovery ? undefined : 'ei-input-row'}>
              <input
                id={`${id}-secret`}
                className="input"
                type={secretShow || useRecovery ? 'text' : 'password'}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                autoComplete={useRecovery ? 'off' : 'current-password'}
                autoCapitalize={useRecovery ? 'characters' : 'none'}
                autoCorrect="off"
                spellCheck={false}
                placeholder={useRecovery ? 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX' : undefined}
                autoFocus
              />
              {!useRecovery && (
                <button type="button" className="btn" onClick={() => setSecretShow((s) => !s)} aria-pressed={secretShow}>
                  {secretShow ? 'Hide' : 'Show'}
                </button>
              )}
            </div>
          </div>
          {busyNote}
          <ErrorAlert error={error} />
          <button type="submit" className="btn btn-primary btn-wide" disabled={!secret || !!busy}>
            Unlock
          </button>
        </form>
        <div className="enc-links">
          <button
            type="button"
            className="btn btn-text"
            disabled={!!busy}
            onClick={() => {
              setUseRecovery((r) => !r);
              setSecret('');
              setError(null);
            }}
          >
            {useRecovery ? 'Use my passphrase instead' : 'Forgot it? Use your recovery key'}
          </button>
          <button type="button" className="btn btn-text" disabled={!!busy} onClick={() => !busy && go({ kind: 'reset' })}>
            Lost both? Start over
          </button>
        </div>
      </div>
    );
    footer = notNow;
  } else {
    body = (
      <div className="ei-panel">
        <div className="enc-notices">
          <Alert kind="success" icon="lock" role="status">
            End-to-end encryption is on. This device is unlocked, and only encrypted data is stored in the cloud.
          </Alert>
          {status?.warning && <Alert kind="warning" role="status">{status.warning}</Alert>}
          {notice && <Alert kind="success" role="status">{notice}</Alert>}
        </div>
        <div className="enc-options">
          <section className="enc-section">
            <div>
              <h3>Recovery key</h3>
              <p className="field-hint">Unlocks your data if you forget the passphrase.</p>
            </div>
            <div className="enc-actions">
              <button type="button" className="btn" onClick={onShowKey} disabled={!!busy}>
                Show<span className="visually-hidden"> recovery key</span>
              </button>
              <button type="button" className="btn" onClick={onNewKey} disabled={!!busy}>
                Create a new one
              </button>
            </div>
          </section>
          <section className="enc-section">
            <div>
              <h3>Sync passphrase</h3>
              <p className="field-hint">You enter it once on each new device.</p>
            </div>
            <button type="button" className="btn" onClick={() => go({ kind: 'change' })} disabled={!!busy}>
              Change
            </button>
          </section>
          <section className="enc-section">
            <div>
              <h3>This device</h3>
              <p className="field-hint">
                Forgetting the key locks Dosely here. Your data stays on this device, encrypted, and opens again once
                you enter your sync passphrase. Signing out also forgets it.
              </p>
            </div>
            {confirmForget ? (
              <div className="enc-actions">
                <button type="button" className="btn" onClick={() => setConfirmForget(false)} disabled={!!busy}>
                  Cancel
                </button>
                <button type="button" className="btn btn-danger" onClick={onForget} disabled={!!busy}>
                  Yes, forget the key
                </button>
              </div>
            ) : (
              <button type="button" className="btn" onClick={() => setConfirmForget(true)} disabled={!!busy}>
                Forget key<span className="visually-hidden"> on this device</span>
              </button>
            )}
          </section>
        </div>
        {busyNote}
        <ErrorAlert error={error} />
      </div>
    );
  }

  const content = (
    <>
      {body}
      {footer && <div className="pane-foot ei-foot">{footer}</div>}
    </>
  );
  if (inline) {
    return (
      <section className="card lock-panel" aria-labelledby={`${id}-title`}>
        <span className="lock-symbol"><Icon name="lock" size={26} /></span>
        <h2 id={`${id}-title`}>{title}</h2>
        {content}
      </section>
    );
  }
  const nested = view.kind !== 'main' && view.kind !== 'setup-done' && view.kind !== 'recovered';
  return (
    <Pane
      key={view.kind}
      title={title}
      name={`encryption:${view.kind}`}
      from={nested ? 'encryption:main' : undefined}
      onClose={nested ? back : close}
      back={nested}
    >
      {content}
    </Pane>
  );
}
