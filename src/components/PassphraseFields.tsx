import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { generatePassphrase, MIN_STRONG_LENGTH, TOKEN_SEPARATORS, type PassphraseStrength, type StrengthLevel } from '../lib/vault';
import { Alert } from './Icon';
import { usePassphraseStrength } from './usePassphraseStrength';

const LEVELS: Record<StrengthLevel, { label: string; bars: number }> = {
  easy: { label: 'Too easy to guess', bars: 1 },
  almost: { label: 'Almost there', bars: 2 },
  strong: { label: 'Strong', bars: 3 },
};

/** What to do about a passphrase that isn't strong yet. */
function advice(pass: string, minLength: number, strength: PassphraseStrength | null): string | null {
  if (!pass || strength?.level === 'strong') return null;
  if (pass.length < minLength) return `Use at least ${minLength} characters (${minLength - pass.length} more).`;
  if (!strength) return null; // not rated yet
  if (strength.level === 'almost') return 'Add another unrelated word.';
  return pass.trim().split(TOKEN_SEPARATORS).filter(Boolean).length >= 3
    ? 'These words repeat or follow a pattern. Use words that have nothing to do with each other.'
    : 'Use three or more unrelated words. Names, dates and swapped letters (like @ for a) are guessed first.';
}

/** Sync and backup files each have their own minimum and their own independent secret. */
export function usePassphrasePair(minimum: number) {
  const minLength = Math.max(minimum, MIN_STRONG_LENGTH);
  const [pass, setPass] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  /** First pick how: a generated passphrase, or one's own. */
  const [mode, setMode] = useState<'choose' | 'generated' | 'own'>('choose');
  const rating = usePassphraseStrength(pass);
  const strong = pass.length >= minLength && rating.strength?.level === 'strong';
  const mismatch = confirm.length > 0 && pass !== confirm;
  const problem = advice(pass, minLength, rating.strength) ?? (mismatch ? 'The two passphrases do not match.' : null);
  // Never valid before the checker has rated it (still loading, or couldn't load).
  const valid = strong && pass === confirm;
  const start = useCallback((next: 'choose' | 'generated' | 'own') => {
    const phrase = next === 'generated' ? generatePassphrase() : '';
    setPass(phrase);
    setConfirm(phrase);
    setShow(false);
    setMode(next);
  }, []);
  const clear = useCallback(() => start('choose'), [start]);
  return { minLength, pass, setPass, confirm, setConfirm, show, setShow, mode, start, ...rating, problem, valid, mismatch, clear };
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
  busy = false,
  onEdit,
}: {
  p: ReturnType<typeof usePassphrasePair>;
  label: string;
  hint: string;
  /** The passphrase is being used: it can't change, or the one on screen wouldn't be the one that was set. */
  busy?: boolean;
  onEdit?: () => void;
}) {
  const id = useId();
  const card = useRef<HTMLDivElement>(null);
  const ownInput = useRef<HTMLInputElement>(null);
  const start = (mode: 'generated' | 'own') => {
    if (busy) return;
    p.start(mode);
    onEdit?.();
  };
  // The button that was pressed is gone (or the words changed): move on to what replaced it.
  // Not when merely shown again (switching tabs), which would take the focus from the tab.
  const shown = useRef({ mode: p.mode, pass: p.pass });
  useEffect(() => {
    const before = shown.current;
    shown.current = { mode: p.mode, pass: p.pass };
    if (p.mode === 'generated' && p.pass !== before.pass) card.current?.focus?.();
    if (p.mode === 'own' && p.mode !== before.mode) ownInput.current?.focus?.();
  }, [p.mode, p.pass]);

  const failed = p.failed && (
    <Alert kind="error" role="alert" actions={<button type="button" className="btn btn-sm" onClick={p.retry}>Retry</button>}>
      Couldn't load the passphrase strength check (are you offline?). A passphrase can't be accepted without it.
    </Alert>
  );

  if (p.mode === 'choose') {
    return (
      <div className="ei-choose" role="group" aria-labelledby={`${id}-choose`}>
        <div className="field-label" id={`${id}-choose`}>{label}</div>
        <button type="button" className="btn btn-primary btn-wide" disabled={busy} onClick={() => start('generated')}>
          Generate one for me
        </button>
        <p className="field-hint">Six random words. The safest choice, and easy to write down.</p>
        <button type="button" className="btn btn-wide" disabled={busy} onClick={() => start('own')}>
          I'll choose my own
        </button>
      </div>
    );
  }

  if (p.mode === 'generated') {
    return (
      <>
        <div className="ei-generated" role="group" aria-label="Your generated passphrase" ref={card} tabIndex={-1}>
          <code className="ei-generated-text" data-testid="generated-passphrase">{p.pass}</code>
          <p className="field-hint">Save it now in a password manager, or write it down. {hint}</p>
          <CopyButton key={p.pass} text={p.pass} />
          {/* Lets the browser's password manager offer to save it. */}
          <input className="visually-hidden" type="password" autoComplete="new-password" value={p.pass} readOnly tabIndex={-1} aria-hidden />
        </div>
        {p.checking && <p className="field-hint" role="status">Checking strength…</p>}
        {failed}
        {p.problem && <Alert kind="warning" role="status">{p.problem}</Alert>}
        <div className="enc-links">
          <button type="button" className="btn btn-text" disabled={busy} onClick={() => start('generated')}>
            Try different words
          </button>
          <button type="button" className="btn btn-text" disabled={busy} onClick={() => start('own')}>
            Choose my own instead
          </button>
        </div>
      </>
    );
  }

  const level = p.strength && LEVELS[p.strength.level];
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
              if (busy) return;
              p.setPass(e.target.value);
              onEdit?.();
            }}
            autoComplete="new-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            readOnly={busy}
            ref={ownInput}
            aria-describedby={`${id}-hint`}
          />
          <button type="button" className="btn" onClick={() => p.setShow(!p.show)} aria-pressed={p.show}
            aria-label={p.show ? 'Hide passphrase' : 'Show passphrase'}>
            {p.show ? 'Hide' : 'Show'}
          </button>
        </div>
        <span className="field-hint" id={`${id}-hint`}>Use three or more unrelated words. {hint}</span>
      </div>
      <div className="ei-meter-wrap" aria-live="polite">
        <div className="ei-meter" data-level={p.strength?.level} aria-hidden>
          {[0, 1, 2].map((i) => (
            <span key={i} className={i < (level?.bars ?? 0) ? 'on' : ''} />
          ))}
        </div>
        <span className="ei-meter-label">{p.checking ? 'Checking strength…' : (level?.label ?? 'Not rated yet')}</span>
      </div>
      {failed}
      {p.problem && <Alert kind="warning" role="status">{p.problem}</Alert>}
      <div className="field">
        <label htmlFor={`${id}-c`}>Confirm passphrase</label>
        <input
          id={`${id}-c`}
          className="input"
          type={p.show ? 'text' : 'password'}
          value={p.confirm}
          onChange={(e) => {
            if (busy) return;
            p.setConfirm(e.target.value);
            onEdit?.();
          }}
          autoComplete="new-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          readOnly={busy}
          aria-invalid={p.mismatch}
        />
      </div>
      <div className="enc-links">
        <button type="button" className="btn btn-text" disabled={busy} onClick={() => start('generated')}>
          Generate one for me
        </button>
      </div>
    </>
  );
}
