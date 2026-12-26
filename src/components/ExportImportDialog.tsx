import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { AppData } from '../../shared/types';
import {
  MIN_PASSPHRASE_LENGTH,
  VaultError,
  decryptVault,
  downloadVault,
  encryptVault,
  readVaultFile,
} from '../lib/vault';
import { ChoiceCards, Segmented } from './controls';
import { Alert, Icon } from './Icon';
import { Pane } from './Pane';
import { PassphraseFields, usePassphrasePair } from './PassphraseFields';
import './ExportImportDialog.css';

interface ExportImportDialogProps {
  data: AppData;
  onImport: (data: AppData, mode: 'merge' | 'replace') => void;
  onClose: () => void;
}

type Tab = 'export' | 'import';
type ImportMode = 'merge' | 'replace';

const TABS: { id: Tab; label: string }[] = [
  { id: 'export', label: 'Export' },
  { id: 'import', label: 'Import' },
];

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Maps any thrown error to a user-facing message. Never includes the passphrase or any data. */
function describeError(e: unknown): string {
  if (e instanceof VaultError) {
    switch (e.code) {
      case 'wrong-passphrase':
        return 'Wrong passphrase, or the file was changed. Check the passphrase and try again.';
      case 'unsupported-version':
        return 'This backup was made by a newer version of the app. Update the app and try again.';
      case 'invalid-file':
        return e.message;
      case 'invalid-data':
        return e.message;
    }
  }
  return 'Something went wrong. Please try again.';
}

export function ExportImportDialog({ data, onImport, onClose }: ExportImportDialogProps) {
  const uid = useId();
  const [tab, setTab] = useState<Tab>('export');
  const fileInput = useRef<HTMLInputElement>(null);

  // Export state
  const passphrase = usePassphrasePair(MIN_PASSPHRASE_LENGTH);
  const clearPassphrase = passphrase.clear;
  const [expBusy, setExpBusy] = useState(false);
  const [expError, setExpError] = useState<string | null>(null);
  const [expDone, setExpDone] = useState(false);

  // Import state
  const [fileName, setFileName] = useState('');
  const [vaultJson, setVaultJson] = useState<unknown>(null);
  const [impPass, setImpPass] = useState('');
  const [impShow, setImpShow] = useState(false);
  const [impBusy, setImpBusy] = useState(false);
  const [impError, setImpError] = useState<string | null>(null);
  const [preview, setPreview] = useState<AppData | null>(null);
  const [mode, setMode] = useState<ImportMode>('merge');
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [imported, setImported] = useState<ImportMode | null>(null);

  /** Bumped whenever a new file is picked (or the dialog goes): a stale file read is dropped. */
  const fileReadRun = useRef(0);
  /** Bumped whenever the file or passphrase changes (or the dialog goes): a result for an older one is dropped. */
  const decryptRun = useRef(0);

  const clearSecrets = useCallback(() => {
    fileReadRun.current += 1;
    decryptRun.current += 1;
    clearPassphrase();
    setImpPass('');
    setVaultJson(null);
    setPreview(null);
  }, [clearPassphrase]);

  // Drop passphrases and decrypted data when the dialog goes away.
  useEffect(() => clearSecrets, [clearSecrets]);

  const close = useCallback(() => {
    clearSecrets();
    onClose();
  }, [clearSecrets, onClose]);

  // ---- Export -------------------------------------------------------------------------------
  const canExport = passphrase.valid && !expBusy;

  const submitExport = async (e: FormEvent) => {
    e.preventDefault();
    if (!canExport) return;
    setExpBusy(true);
    setExpError(null);
    setExpDone(false);
    try {
      const file = await encryptVault(data, passphrase.pass);
      downloadVault(file);
      setExpDone(true);
    } catch (err) {
      setExpError(describeError(err));
    } finally {
      setExpBusy(false);
    }
  };

  // ---- Import -------------------------------------------------------------------------------
  const resetPreview = () => {
    decryptRun.current += 1; // a decryption under way no longer applies
    setImpBusy(false);
    setPreview(null);
    setConfirmReplace(false);
  };

  const onPickFile = async (file: File | undefined) => {
    setImpError(null);
    fileReadRun.current += 1;
    resetPreview();
    setVaultJson(null);
    setFileName('');
    if (!file) return;
    const readRun = fileReadRun.current;
    try {
      const json = await readVaultFile(file);
      if (readRun !== fileReadRun.current) return; // another file was chosen meanwhile
      setVaultJson(json);
      setFileName(file.name);
    } catch (err) {
      if (readRun === fileReadRun.current) setImpError(describeError(err));
    }
  };

  const submitDecrypt = async (e: FormEvent) => {
    e.preventDefault();
    if (vaultJson === null || impPass.length === 0 || impBusy) return;
    setImpError(null);
    resetPreview();
    setImpBusy(true);
    const run = decryptRun.current;
    try {
      const decrypted = await decryptVault(vaultJson, impPass);
      // Not if the file or passphrase changed meanwhile: it's for the old ones.
      if (run === decryptRun.current) setPreview(decrypted);
    } catch (err) {
      if (run === decryptRun.current) setImpError(describeError(err));
    } finally {
      if (run === decryptRun.current) setImpBusy(false);
    }
  };

  const doImport = () => {
    if (!preview) return;
    onImport(preview, mode);
    setImported(mode);
    setPreview(null);
    setVaultJson(null);
    setImpPass('');
    setFileName('');
  };

  const onImportClick = () => (mode === 'replace' ? setConfirmReplace(true) : doImport());

  const exportFormId = `${uid}-export-form`;
  const importFormId = `${uid}-import-form`;

  // ---- Footer -------------------------------------------------------------------------------
  let footer;
  if (tab === 'export') {
    footer = (
      <button type="submit" form={exportFormId} className="btn btn-primary" disabled={!canExport}>
        {expBusy ? 'Encrypting…' : 'Download encrypted file'}
      </button>
    );
  } else if (preview) {
    footer = confirmReplace ? (
      <>
        <button type="button" className="btn" onClick={() => setConfirmReplace(false)}>
          Go back
        </button>
        <button type="button" className="btn btn-danger" onClick={doImport}>
          Yes, replace everything
        </button>
      </>
    ) : (
      <>
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className={mode === 'replace' ? 'btn btn-danger' : 'btn btn-primary'}
          onClick={onImportClick}
        >
          {mode === 'replace' ? 'Replace my data…' : 'Merge into my data'}
        </button>
      </>
    );
  } else {
    footer = imported ? (
      <button type="button" className="btn btn-primary" onClick={close}>Done</button>
    ) : (
      <button
        type="submit"
        form={importFormId}
        className="btn btn-primary"
        disabled={vaultJson === null || impPass.length === 0 || impBusy}
      >
        {impBusy ? 'Decrypting…' : 'Decrypt and preview'}
      </button>
    );
  }

  // ---- Render -------------------------------------------------------------------------------
  const namesShown = preview ? preview.medications.slice(0, 8).map((m) => m.name) : [];
  const namesExtra = preview ? preview.medications.length - namesShown.length : 0;

  return (
    <Pane title="Back up or move your data" onClose={close}>
      <Segmented<Tab> label="Export or import" items={TABS} value={tab} onChange={setTab} panels={uid} />

      {tab === 'export' && (
        <div role="tabpanel" id={`${uid}-export`} aria-labelledby={`${uid}-export-tab`} className="ei-panel">
          <p className="ei-lead">
            Your file is encrypted on this device before it is saved, and only its passphrase can open it. Nothing is
            sent to any server.
          </p>
          <p className="ei-summary">
            <strong>Included:</strong> {plural(data.medications.length, 'medication')} and{' '}
            {plural(data.doseLogs.length, 'dose record')}.
          </p>

          <Alert kind="warning">
            <strong>A backup has no recovery key.</strong> If you lose its passphrase, nobody can open the file. Your
            sync recovery key doesn't work here.
          </Alert>

          <form id={exportFormId} onSubmit={submitExport} className="ei-form" autoComplete="off">
            <PassphraseFields
              p={passphrase}
              label="Passphrase for this file"
              hint="You'll need it to open the file."
              busy={expBusy}
              onEdit={() => {
                setExpDone(false);
                setExpError(null);
              }}
            />
            {expError && (
              <Alert kind="error" role="alert">
                {expError}
              </Alert>
            )}
            {expDone && (
              <Alert kind="success" role="status">
                Encrypted file saved. Keep your passphrase safe: it is the only way to open the file on your other
                device.
              </Alert>
            )}
          </form>
        </div>
      )}

      {tab === 'import' && (
        <div role="tabpanel" id={`${uid}-import`} aria-labelledby={`${uid}-import-tab`} className="ei-panel">
          {imported ? (
            <Alert kind="success" role="status">
              {imported === 'merge'
                ? 'Your backup was merged into your data.'
                : 'Your data was replaced with the backup.'}
            </Alert>
          ) : (
            <>
              <p className="ei-lead">
                Choose a <strong>.medvault</strong> file made by Dosely and enter the passphrase you used. It is decrypted
                on this device only.
              </p>

              <form id={importFormId} onSubmit={submitDecrypt} className="ei-form" autoComplete="off">
                <div className="field">
                  <label htmlFor={`${uid}-choose`}>Backup file</label>
                  <div className="ei-file">
                    <Icon name="doc" size={22} />
                    <span id={`${uid}-file-name`} aria-live="polite">{fileName || 'No file chosen'}</span>
                    <input
                      ref={fileInput}
                      id={`${uid}-imp-file`}
                      type="file"
                      hidden
                      accept=".medvault,application/json"
                      onChange={(e) => {
                        void onPickFile(e.target.files?.[0]);
                        e.target.value = ''; // Allow the same file to be chosen again after a failed read.
                      }}
                    />
                    <button
                      type="button"
                      id={`${uid}-choose`}
                      className="btn btn-sm"
                      aria-describedby={`${uid}-file-name`}
                      onClick={() => fileInput.current?.click()}
                    >
                      {fileName ? 'Change' : 'Choose file'}
                    </button>
                  </div>
                </div>

                <div className="field">
                  <label htmlFor={`${uid}-imp-pass`}>Passphrase</label>
                  <div className="ei-input-row">
                    <input
                      id={`${uid}-imp-pass`}
                      className="input"
                      type={impShow ? 'text' : 'password'}
                      value={impPass}
                      onChange={(e) => {
                        setImpPass(e.target.value);
                        resetPreview();
                        setImpError(null);
                      }}
                      autoComplete="off"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setImpShow((s) => !s)}
                      aria-pressed={impShow}
                      aria-label={impShow ? 'Hide passphrase' : 'Show passphrase'}
                    >
                      {impShow ? 'Hide' : 'Show'}
                    </button>
                  </div>
                </div>
              </form>

              {impError && (
                <Alert kind="error" role="alert">
                  {impError}
                </Alert>
              )}

              {preview && (
                <div className="ei-preview" aria-live="polite">
                  <Alert kind="success">
                    Decrypted successfully. This backup contains {plural(preview.medications.length, 'medication')}
                    {preview.medications.length > 0 && (
                      <>
                        : {namesShown.join(', ')}
                        {namesExtra > 0 && ` and ${namesExtra.toLocaleString()} more`}
                      </>
                    )}
                    {' '}and {plural(preview.doseLogs.length, 'dose record')}.
                  </Alert>

                  <div className="field">
                    <div className="field-label" id={`${uid}-mode`}>How should it be imported?</div>
                    <ChoiceCards<ImportMode>
                      labelledBy={`${uid}-mode`}
                      value={mode}
                      onChange={(next) => {
                        setMode(next);
                        setConfirmReplace(false);
                      }}
                      items={[
                        {
                          id: 'merge',
                          label: 'Merge with my current data',
                          hint: 'Keeps what you have and adds the backup. If a medication is in both, the most recently edited copy wins.',
                        },
                        {
                          id: 'replace',
                          label: 'Replace all my data',
                          hint: 'Deletes everything currently on this device first.',
                        },
                      ]}
                    />
                  </div>

                  {confirmReplace && (
                    <Alert kind="error" role="alert">
                      This will permanently delete your {plural(data.medications.length, 'medication')} and{' '}
                      {plural(data.doseLogs.length, 'dose record')} on this device and replace them with the backup.
                      This cannot be undone. Export first if you want a copy.
                    </Alert>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
      <div className="pane-foot ei-foot">{footer}</div>
    </Pane>
  );
}
