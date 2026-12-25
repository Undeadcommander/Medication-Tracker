import { useCallback, useEffect, useId, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { isAbortError, searchDrugs, suggestSpellings, type DrugStrength, type DrugSuggestion } from '../lib/drugLookup';
import { animatesOut } from '../lib/leave';

export interface MedicationNameInputProps {
  id?: string;
  value: string;
  onChange: (text: string) => void;
  /** The name is one the search knows, with the strengths it comes in. */
  onPick: (pick: { name: string; strengths: DrugStrength[] }) => void;
  autoFocus?: boolean;
}

const DEBOUNCE_MS = 250;

function norm(s: string): string {
  return s.trim().toLowerCase();
}

export function MedicationNameInput({ id, value, onChange, onPick, autoFocus }: MedicationNameInputProps) {
  const autoId = useId();
  const inputId = id ?? `${autoId}-input`;
  const listId = `${autoId}-list`;
  const statusId = `${autoId}-status`;

  const [items, setItems] = useState<DrugSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [loading, setLoading] = useState(false);
  const [spellings, setSpellings] = useState<string[]>([]);
  /** The query the current items/spellings were fetched for. */
  const [searched, setSearched] = useState('');
  // The latest, so a search started earlier reports to it.
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;

  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const inputRef = useRef<HTMLInputElement>(null);

  const cancelPending = useCallback(() => {
    window.clearTimeout(timerRef.current);
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => cancelPending, [cancelPending]);

  const runSearch = useCallback(async (query: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const found = await searchDrugs(query, controller.signal);
      let alternatives: string[] = [];
      if (found.length === 0) {
        alternatives = await suggestSpellings(query, controller.signal).catch((e: unknown) => {
          if (isAbortError(e)) throw e;
          return [];
        });
      }
      if (controller.signal.aborted) return;
      setItems(found);
      setSpellings(alternatives);
      setSearched(query.trim());
      setActive(-1);
      setOpen(found.length > 0 && document.activeElement === inputRef.current);
      setLoading(false);
      // (Not when it comes in more than one kind, e.g. eye drops and tablets: that's the user's to pick.)
      const exact = found.filter((s) => norm(s.name) === norm(query));
      if (exact.length === 1) onPickRef.current({ name: query, strengths: exact[0].strengths });
    } catch (e) {
      if (isAbortError(e) || controller.signal.aborted) return;
      // Network/API failure: stay quiet, free text keeps working.
      setItems([]);
      setSpellings([]);
      setOpen(false);
      setLoading(false);
    }
  }, []);

  const scheduleSearch = useCallback(
    (text: string) => {
      cancelPending();
      // Don't let Enter choose a previous query's result while the new search is in flight.
      setItems([]);
      setOpen(false);
      setActive(-1);
      if (text.trim().length < 2) {
        setSpellings([]);
        setSearched('');
        setLoading(false);
        return;
      }
      setLoading(true);
      timerRef.current = window.setTimeout(() => void runSearch(text), DEBOUNCE_MS);
    },
    [cancelPending, runSearch],
  );

  const handleInput = (e: ChangeEvent<HTMLInputElement>) => {
    const text = e.target.value;
    onChange(text);
    scheduleSearch(text);
  };

  const selectSuggestion = (s: DrugSuggestion) => {
    cancelPending();
    setLoading(false);
    setOpen(false);
    setActive(-1);
    onChange(s.name);
    onPick({ name: s.name, strengths: s.strengths });
    setSearched(''); // chosen: coming back to the field doesn't offer the list again
  };

  const applySpelling = (word: string) => {
    inputRef.current?.focus();
    onChange(word);
    cancelPending();
    void runSearch(word);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'ArrowDown':
        if (items.length === 0) return;
        e.preventDefault();
        if (!open) {
          setOpen(true);
          setActive(0);
        } else {
          setActive((i) => (i + 1) % items.length);
        }
        break;
      case 'ArrowUp':
        if (items.length === 0) return;
        e.preventDefault();
        if (!open) {
          setOpen(true);
          setActive(items.length - 1);
        } else {
          setActive((i) => (i <= 0 ? items.length - 1 : i - 1));
        }
        break;
      case 'Enter': {
        if (e.nativeEvent.isComposing) return;
        // Enter belongs to the name field, even while suggestions are loading.
        e.preventDefault();
        if (!open || !items.length) break;
        const exact = items.filter((item) => norm(item.name) === norm(value));
        // Don't silently choose a route when several share the same name.
        if (active < 0 && exact.length > 1) {
          setActive(items.indexOf(exact[0]));
          break;
        }
        selectSuggestion(items[active] ?? exact[0] ?? items[0]);
        break;
      }
      case 'Escape':
        if (open) {
          // Close the list only; don't let an enclosing dialog treat this as "close".
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          setActive(-1);
        }
        break;
      case 'Tab':
        setOpen(false);
        break;
    }
  };

  const showSpellings = !loading && !open && spellings.length > 0 && searched === value.trim();
  const expanded = open && items.length > 0;
  const activeId = expanded && active >= 0 ? `${listId}-opt-${active}` : undefined;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  let status = '';
  if (loading) status = 'Searching medications…';
  else if (expanded) status = `${items.length} suggestion${items.length === 1 ? '' : 's'} available`;
  else if (showSpellings) status = `No matches. Did you mean ${spellings.join(' or ')}?`;

  return (
    <div className="medname">
      <div className="medname-box">
        <input
          ref={inputRef}
          id={inputId}
          className="input"
          type="text"
          maxLength={200}
          role="combobox"
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          aria-describedby={statusId}
          autoComplete="off"
          autoCapitalize="words"
          autoCorrect="off"
          spellCheck={false}
          autoFocus={autoFocus}
          placeholder="e.g. Lisinopril"
          value={value}
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            if (items.length > 0 && searched === value.trim()) setOpen(true);
          }}
          onBlur={() => {
            setOpen(false);
            setActive(-1);
          }}
        />
        {loading && <span className="spinner" aria-hidden />}
        {expanded && (
          <ul ref={animatesOut} id={listId} role="listbox" aria-label="Medication suggestions" className="select-list">
            {items.map((s, i) => (
              <li
                key={`${s.name}|${s.route ?? ''}|${i}`}
                id={`${listId}-opt-${i}`}
                role="option"
                aria-selected={i === active}
                className={`select-option${i === active ? ' is-active' : ''}`}
                // Keep focus in the input so blur doesn't close the list before the click lands.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => selectSuggestion(s)}
                onMouseMove={() => i !== active && setActive(i)}
              >
                <span>{s.name}</span>
                {s.route && <span className="muted">{s.route}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div id={statusId} className="visually-hidden" role="status" aria-live="polite">
        {status}
      </div>

      {showSpellings && (
        <div className="medname-spell">
          Did you mean
          {spellings.map((word) => (
            <button key={word} type="button" className="btn btn-sm" onClick={() => applySpelling(word)}>
              {word}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
