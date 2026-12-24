import { useCallback, useId, useState } from 'react';
import { generatePassphrase } from '../lib/vault';
import { Alert } from './Icon';
import { usePassphraseStrength } from './usePassphraseStrength';

/** Sync and backup files each have their own minimum and their own independent secret. */
export function usePassphrasePair(minLength: number) {
  const [pass, setPass] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [generated, setGenerated] = useState(false);
  const rating = usePassphraseStrength(pass);
  const tooShort = pass.length < minLength;
  const mismatch = confirm.length > 0 && pass !== confirm;
  let problem: string | null = null;
  if (pass && tooShort) problem = `Use at least ${minLength} characters (${minLength - pass.length} more).`;
  else if (rating.strength && rating.strength.score < 1) problem = 'That passphrase is too easy to guess. Try a longer one or use the generator.';
  else if (mismatch) problem = 'The two passphrases do not match.';
  // Never valid before the checker has rated it (still loading, or couldn't load).
  const valid = !tooShort && rating.strength !== null && rating.strength.score >= 1 && pass === confirm;
  const clear = useCallback(() => {
    setPass('');
    setConfirm('');
    setGenerated(false);
    setShow(false);
  }, []);
  return { minLength, pass, setPass, confirm, setConfirm, show, setShow, generated, setGenerated, ...rating, problem, valid, mismatch, clear };
}

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('ok');
    } catch {
      setCopied('fail');
    }
  };
  return (
    <>
      <button type="button" className="btn btn-sm" onClick={copy}>
        {copied === 'ok' ? 'Copied' : 'Copy'}
      </button>
      {copied === 'fail' && (
        <span className="field-hint copy-error" role="status">
          Copying was blocked. Select the text and copy it manually.
        </span>
      )}
    </>
  );
}

export function PassphraseFields({
  p,
  label,
  hint,
  onEdit,
}: {
  p: ReturnType<typeof usePassphrasePair>;
  label: string;
  hint: string;
  onEdit?: () => void;
}) {
  const id = useId();
  const filled = p.strength ? Math.max(1, p.strength.score) : 0;
  const generate = () => {
    const phrase = generatePassphrase();
    p.setPass(phrase);
    p.setConfirm(phrase);
    p.setShow(true);
    p.setGenerated(true);
    onEdit?.();
  };
  return (
    <>
      <div className="field">
        <label htmlFor={`${id}-p`}>{label}</label>
        <div className="ei-input-row">
          <input
            id={`${id}-p`}
            className="input"
            type={p.show ? 'text' : 'password'}
            value={p.pass}
            onChange={(e) => {
              p.setPass(e.target.value);
              if (p.generated) p.setConfirm('');
              p.setGenerated(false);
              onEdit?.();
            }}
            autoComplete="new-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-describedby={`${id}-hint`}
          />
          <button type="button" className="btn" onClick={() => p.setShow(!p.show)} aria-pressed={p.show}
            aria-label={p.show ? 'Hide passphrase' : 'Show passphrase'}>
            {p.show ? 'Hide' : 'Show'}
          </button>
        </div>
        <span className="field-hint" id={`${id}-hint`}>At least {p.minLength} characters. Several random words work best.</span>
      </div>
      {!p.generated && (
        <div className="field">
          <label htmlFor={`${id}-c`}>Confirm passphrase</label>
          <input
            id={`${id}-c`}
            className="input"
            type={p.show ? 'text' : 'password'}
            value={p.confirm}
            onChange={(e) => {
              p.setConfirm(e.target.value);
              onEdit?.();
            }}
            autoComplete="new-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={p.mismatch}
          />
        </div>
      )}
      <div className="ei-meter-wrap" aria-live="polite">
        <div className="ei-meter" data-score={p.strength?.score} aria-hidden>
          {[0, 1, 2, 3].map((i) => (
            <span key={i} className={i < filled ? 'on' : ''} />
          ))}
        </div>
        <span className="ei-meter-label">
          {p.checking ? 'Checking strength…' : p.strength ? `Strength: ${p.strength.label}` : 'Strength: not set'}
        </span>
      </div>
      {p.failed && (
        <Alert kind="error" role="alert" actions={<button type="button" className="btn btn-sm" onClick={p.retry}>Retry</button>}>
          Couldn't load the passphrase strength check (are you offline?). A passphrase can't be accepted without it.
        </Alert>
      )}
      {p.problem && <Alert kind="warning" role="status">{p.problem}</Alert>}
      {p.generated ? (
        <div className="ei-generated" role="group" aria-label="Generated passphrase">
          {/* Let the full phrase wrap on a phone, and hide this copy with the field. */}
          {p.show && <code className="ei-generated-text" data-testid="generated-passphrase">{p.pass}</code>}
          <p className="field-hint">Save it in a password manager or write it down. {hint}</p>
          <CopyButton text={p.pass} />
        </div>
      ) : (
        <div>
          <button type="button" className="btn" onClick={generate}>
            Generate a strong passphrase
          </button>
        </div>
      )}
    </>
  );
}
