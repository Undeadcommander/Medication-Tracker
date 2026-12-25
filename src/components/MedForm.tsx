import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { applyScheduleEdit, describeSchedule, makeSchedule, normalizeTimes, toDateKey } from '../../shared/schedule';
import type { DoseLog, DrugInfo, Medication } from '../../shared/types';
import { fetchDrugInfo, parseStrengthLabel, searchDrugs, type DrugStrength } from '../lib/drugLookup';
import { MED_COLORS, newId } from '../lib/store';
import { scheduleEditTime } from '../lib/doses';
import { animatesOut } from '../lib/leave';
import { supplyOnHand } from '../lib/supply';
import { Select, Stepper } from './controls';
import { Alert, Icon } from './Icon';
import { MedicationNameInput } from './MedicationNameInput';
import { MedIcon } from './MedIcon';
import { ConfirmBar, Pane } from './Pane';
import { DateField } from './pickers';
import { earliestEnd, restartDate, ScheduleEditor, type RestartDay } from './ScheduleEditor';
import '../styles/medication.css';

/** What's been filled in so far, so leaving the form for another view doesn't lose it. */
export interface MedFormDraft {
  /** `updatedAt` of the medication being edited: a draft of an older version isn't used. */
  base: string | undefined;
  med: Medication;
  shownSupply: number | undefined;
  lookup: Lookup;
  restart: RestartDay;
  more: boolean;
}

interface Props {
  initial?: Medication;
  /** All dose logs, to work out the supply on hand for `initial`. */
  logs: DoseLog[];
  existingCount: number;
  /** `supplyShownAs`: the on-hand count the form opened with (a different value is a new count). */
  onSave: (med: Medication, supplyShownAs?: number) => void;
  onClose: () => void;
  /** Show only the schedule (frequency, times, end date): the "Change schedule" view. Needs `initial`. */
  scheduleOnly?: boolean;
  /** What was filled in when the form was last left without closing it. */
  draft?: MedFormDraft;
  onDraft?: (draft: MedFormDraft) => void;
}

/** `failed`: the databases couldn't be reached, which says nothing about the medication. */
type Lookup = 'idle' | 'loading' | 'found' | 'none' | 'failed';

const FORMS = ['Tablet', 'Capsule', 'Softgel', 'Extended-release tablet', 'Liquid', 'Suspension', 'Injection', 'Inhaler', 'Patch', 'Cream', 'Drops', 'Spray', 'Other'];
const COLOR_NAMES = ['Teal', 'Blue', 'Purple', 'Pink', 'Orange', 'Gold', 'Green', 'Gray'];

function blankMed(colorIndex: number): Medication {
  const now = new Date().toISOString();
  return {
    id: newId(),
    name: '',
    dosage: '',
    quantityPerDose: 1,
    color: MED_COLORS[colorIndex % MED_COLORS.length],
    schedule: makeSchedule('daily'),
    notificationsEnabled: true,
    createdAt: now,
    updatedAt: now,
  };
}

function hasUsefulInfo(info: DrugInfo): boolean {
  return Boolean(info.rxcui || info.genericName || info.purpose || info.indications);
}

const norm = (s: string | undefined) => (s ?? '').trim().toLowerCase();

function DrugDescription({ info, name }: { info: DrugInfo; name: string }) {
  const [expanded, setExpanded] = useState(false);
  const [expandable, setExpandable] = useState(false);
  const generic = info.genericName && norm(info.genericName) !== norm(name) ? `${info.genericName}. ` : '';
  const summary = info.purpose || info.indications || info.drugClasses[0] || 'Recognized medication';
  // The summary may already end mid-sentence. Prefer the longer label when it continues it.
  const uses = info.indications;
  const full = uses && !uses.startsWith(summary.replace(/…$/, '')) ? `${summary} Uses: ${uses}` : uses || summary;
  const dailyMed = full.endsWith('…') && info.sources.find((source) => source.label === 'DailyMed');
  const description = useRef<HTMLSpanElement>(null);

  function toggleDescription() {
    const box = description.current;
    const label = box?.querySelector('.lookup-full');
    if (expanded && box && label) {
      // A reversed transition takes only the fraction already opened.
      const progress = getComputedStyle(label).getPropertyValue('--lookup-opacity');
      box.style.setProperty('--close-fraction', progress);
    }
    setExpanded(!expanded);
  }

  useEffect(() => {
    const box = description.current;
    const label = box?.querySelector('.lookup-full');
    if (!box || !label) return;
    const observer = new ResizeObserver(([{ contentRect }]) => {
      const hasMore = contentRect.height > 2 * parseFloat(getComputedStyle(label).lineHeight) + 0.5;
      box.style.setProperty('--full-height', `${contentRect.height}px`);
      setExpandable(hasMore);
      if (!hasMore) setExpanded(false);
    });
    observer.observe(label);
    return () => observer.disconnect();
  }, []);

  return (
    <p className="lookup is-found" aria-live="polite">
      <Icon name="check" size={18} weight={2.5} />
      <span ref={description} className={expanded ? 'lookup-description is-expanded' : 'lookup-description'}>
        {expandable && <span className="lookup-preview clamp">{generic}{full}</span>}
        <span className="lookup-full">
          {generic}{full}
          {dailyMed && (
            <> <a href={dailyMed.url} target="_blank" rel="noopener noreferrer">View on DailyMed</a></>
          )}
        </span>
      </span>
      {expandable && (
        <button type="button" aria-label="Medication description" aria-expanded={expanded} onClick={toggleDescription}>
          <Icon name="down" size={22} weight={2.5} />
        </button>
      )}
    </p>
  );
}

/** What the user can fill in, to tell whether anything was. */
const filledIn = (m: Medication) =>
  JSON.stringify(
    [m.name, m.dosage, m.form, m.quantityPerDose, m.instructions, m.supplyRemaining, m.refillDate, m.prescriber, m.pharmacy, m.notes, m.color, m.notificationsEnabled, m.schedule].map(
      (v) => v ?? '',
    ),
  );

interface StrengthChoice {
  rxcui: string;
  text: string;
  dosage: string;
  form?: string;
}

/** The strengths a medication comes in, as short as they can be told apart: "10 mg", else "10 mg tablet". */
function strengthChoices(strengths: DrugStrength[]): StrengthChoice[] {
  const all = strengths.map((s) => ({ rxcui: s.rxcui, label: s.label, ...parseStrengthLabel(s.label) }));
  const seen = new Set<string>();
  const out: StrengthChoice[] = [];
  for (const { rxcui, label, dosage, form } of all) {
    const same = all.filter((x) => x.dosage === dosage);
    const text = same.every((x) => x.form === form) ? dosage : form ? `${dosage} ${form.toLowerCase()}` : label;
    if (seen.has(text)) continue;
    seen.add(text);
    out.push({ rxcui, text, dosage, form });
  }
  return out;
}

export function MedForm({ initial, logs, existingCount, onSave, onClose, scheduleOnly = false, draft: saved, onDraft }: Props) {
  const uid = useId();
  const [base] = useState(initial?.updatedAt);
  const [draft] = useState(() => (saved && saved.base === base ? saved : undefined));
  // The supply field shows (and saves) what's on hand now, not the stored baseline count.
  const [shownSupply] = useState(() => (draft ? draft.shownSupply : initial ? supplyOnHand(initial, logs) : undefined));
  const [med, setMed] = useState<Medication>(
    () => draft?.med ?? (initial ? { ...initial, supplyRemaining: shownSupply } : blankMed(existingCount)),
  );
  // (A lookup under way when the form was left is started again by the name effect below.)
  const [lookup, setLookup] = useState<Lookup>(() =>
    draft ? (draft.lookup === 'loading' ? 'idle' : draft.lookup) : initial?.drugInfo ? 'found' : 'idle',
  );
  const [error, setError] = useState<string | null>(null);
  const [restart, setRestart] = useState<RestartDay>(draft?.restart ?? 'today');
  const [more, setMore] = useState(draft?.more ?? false);
  // As typed: "1." isn't a finished number yet.
  const [supply, setSupply] = useState(String(med.supplyRemaining ?? ''));
  /** The strengths offered for `name`, and whether "Other" was chosen instead. */
  const [offered, setOffered] = useState<{ name: string; choices: StrengthChoice[] } | null>(null);
  const [other, setOther] = useState(false);
  const lookupFor = useRef<string>(lookup === 'found' || lookup === 'none' ? norm(med.name) : '');
  const abortRef = useRef<AbortController | null>(null);

  const onDraftRef = useRef(onDraft);
  onDraftRef.current = onDraft;
  const touched = useRef(Boolean(draft));
  useEffect(() => {
    if (!touched.current) return;
    onDraftRef.current?.({ base, med, shownSupply, lookup, restart, more });
  }, [base, med, shownSupply, lookup, restart, more]);

  const update = (fn: (m: Medication) => Medication) => {
    touched.current = true;
    setMed(fn);
  };
  const set = <K extends keyof Medication>(k: K, v: Medication[K]) => update((m) => ({ ...m, [k]: v }));

  const runLookup = (name: string, rxcui?: string) => {
    const key = norm(name);
    if (key.length < 3) return;
    lookupFor.current = key;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    // (A picked strength only adds detail: what's found already stays up meanwhile.)
    setLookup((l) => (rxcui && l === 'found' ? l : 'loading'));
    fetchDrugInfo(name.trim(), rxcui, ctrl.signal)
      .then((info) => {
        if (ctrl.signal.aborted) return;
        const found = hasUsefulInfo(info);
        setMed((m) => ({ ...m, drugInfo: found ? info : undefined }));
        setLookup(found ? 'found' : 'none');
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setLookup((l) => (l === 'found' ? l : 'failed'));
      });
  };

  // Auto-recognize typed names (no suggestion picked) after the user pauses.
  useEffect(() => {
    const key = norm(med.name);
    if (scheduleOnly || key.length < 3 || key === lookupFor.current) return;
    // Editing one that isn't in the databases: only looked up again once its name changes.
    if (initial && key === norm(initial.name)) return;
    const t = setTimeout(() => runLookup(med.name), 1200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [med.name]);

  // A known medication (being edited, or picked up from a draft): offer its strengths again.
  useEffect(() => {
    if (scheduleOnly || !med.drugInfo) return;
    const ctrl = new AbortController();
    const name = med.name;
    searchDrugs(name, ctrl.signal)
      .then((found) => {
        // The same name can come as a pill and as a liquid: the one this strength belongs to.
        const lists = found.filter((s) => norm(s.name) === norm(name)).map((s) => strengthChoices(s.strengths));
        const own = lists.length > 1 ? lists.filter((l) => l.some((c) => c.dosage === med.dosage)) : lists;
        if (!ctrl.signal.aborted && own.length === 1) setOffered((o) => o ?? { name: norm(name), choices: own[0] });
      })
      .catch(() => {});
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => () => abortRef.current?.abort(), []);

  // Closing (the cross, Escape, Back) with something filled in asks first.
  const [unchanged] = useState(() => filledIn(initial ? { ...initial, supplyRemaining: shownSupply } : blankMed(existingCount)));
  const [leaving, setLeaving] = useState<HTMLElement | null>(null);
  const close = () => {
    if (restart === 'today' && filledIn(med) === unchanged) return onClose();
    setLeaving((l) => l ?? (document.activeElement as HTMLElement | null) ?? document.body);
  };
  const leaveBar = leaving && (
    <ConfirmBar
      question={initial ? 'Discard your changes?' : 'Discard this medication?'}
      stay="Keep editing"
      go="Discard"
      onStay={() => {
        setLeaving(null);
        leaving.focus();
      }}
      onGo={onClose}
    />
  );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const name = med.name.trim();
    if (!name) return setError('Enter a medication name.');
    const s = med.schedule;
    if (s.useSpecificTimes && (!s.times.length || normalizeTimes(s.times).length !== s.times.length)) {
      return setError('Each dose time must be filled in and different.');
    }
    if (s.preset === 'custom' && s.unit === 'week' && !s.weekdays?.length) return setError('Choose at least one day of the week.');
    if (s.endDate && s.endDate < s.startDate) return setError('The end date must be after the start date.');
    if (s.endDate && scheduleOnly && s.endDate < earliestEnd(s.startDate, restart)) {
      return setError(`The end date can't be before the new schedule starts (${restart}).`);
    }
    const edited = { ...s, times: s.useSpecificTimes ? normalizeTimes(s.times) : s.times };
    // An edited rule applies from now on (or from the day chosen); earlier doses keep the rule they
    // were logged against.
    let schedule = edited;
    if (initial && scheduleOnly) {
      const now = new Date();
      const day = restartDate(restart, now);
      const at = restart === 'tomorrow' ? day : scheduleEditTime(initial, logs, now, true);
      schedule = applyScheduleEdit(initial.schedule, edited, at, toDateKey(day));
    } else if (initial) {
      schedule = applyScheduleEdit(initial.schedule, edited, scheduleEditTime(initial, logs));
    }
    touched.current = false; // saved: no draft to keep
    onSave(
      {
        ...med,
        // Added now, however long ago the form was opened: earlier doses don't count as missed.
        ...(!initial && { createdAt: new Date().toISOString() }),
        name,
        dosage: med.dosage.trim(),
        instructions: med.instructions?.trim() || undefined,
        notes: med.notes?.trim() || undefined,
        prescriber: med.prescriber?.trim() || undefined,
        pharmacy: med.pharmacy?.trim() || undefined,
        schedule,
      },
      shownSupply,
    );
  };

  const errorAlert = error && (
    <Alert kind="error" role="alert">
      {error}
    </Alert>
  );

  if (scheduleOnly && initial) {
    return (
      <Pane title={`Change schedule: ${initial.name}`} onClose={close} back from={`med:${initial.id}`}>
        {leaveBar}
        <form className="stack med-form schedule-form" onSubmit={submit} noValidate>
          <ScheduleEditor
            value={med.schedule}
            savedStartDate={initial.schedule.startDate}
            restart={restart}
            onRestartChange={(r) => {
              touched.current = true;
              setRestart(r);
            }}
            onChange={(s) => set('schedule', s)}
          />
          <div className="sched-summary">
            <strong>
              {describeSchedule(med.schedule)}, starting {restart}
            </strong>
            <span>
              {restart === 'tomorrow'
                ? "Today stays on your current schedule. Doses you've already logged don't change."
                : "Doses you've already logged, including today's, don't change."}
            </span>
          </div>
          {errorAlert}
          <div className="pane-foot">
            <button type="button" className="btn btn-lg" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary btn-lg">
              Save schedule
            </button>
          </div>
        </form>
      </Pane>
    );
  }

  const info = med.drugInfo;
  const choices = offered && offered.name === norm(med.name) && offered.choices.length ? offered.choices : null;
  const sameDosage = choices?.filter((c) => c.dosage === med.dosage) ?? [];
  const chosen = sameDosage.find((c) => !c.form || norm(c.form) === norm(med.form)) ?? (sameDosage.length === 1 ? sameDosage[0] : undefined);
  const typeStrength = !choices || other || (Boolean(med.dosage) && !chosen);
  // Without a database entry to fill it in, the form is asked for up front.
  const unknown = lookup === 'none' || lookup === 'failed' || (lookup === 'idle' && Boolean(initial) && !info);
  const forms = med.form && !FORMS.some((f) => norm(f) === norm(med.form)) ? [med.form, ...FORMS] : FORMS;

  const formField = (
    <div className="field">
      <span className="field-label" id={`${uid}-form-label`}>
        Form
      </span>
      <Select
        labelledBy={`${uid}-form-label`}
        options={forms}
        value={forms.find((f) => norm(f) === norm(med.form))}
        placeholder="Select a form"
        icon={(f) => <MedIcon form={f} color={med.color} name={med.name} size={30} />}
        onChange={(f) => set('form', f)}
      />
    </div>
  );

  return (
    <Pane title={initial ? `Edit ${initial.name}` : 'Add medication'} onClose={close} from={initial && `med:${initial.id}`}>
      {leaveBar}
      <form className="stack med-form" onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor={`${uid}-name`}>Medication name</label>
          <MedicationNameInput
            id={`${uid}-name`}
            value={med.name}
            autoFocus={!initial && !draft}
            onChange={(text) => {
              const key = norm(text);
              if (initial?.drugInfo && key === norm(initial.name)) {
                // Restored the original medication name: keep its saved drug information.
                abortRef.current?.abort();
                lookupFor.current = key;
                update((m) => ({ ...m, name: text, drugInfo: initial.drugInfo }));
                setLookup('found');
              } else if (key !== lookupFor.current) {
                // The name no longer matches the looked-up drug: drop its info and any lookup in flight.
                abortRef.current?.abort();
                lookupFor.current = '';
                update((m) => ({ ...m, name: text, drugInfo: undefined }));
                setLookup('idle');
              } else {
                set('name', text);
              }
            }}
            onPick={({ name, strengths }) => {
              setOffered({ name: norm(name), choices: strengthChoices(strengths) });
              setOther(false);
              if (norm(name) !== lookupFor.current) runLookup(name);
            }}
          />
          {lookup === 'found' && info ? (
            <DrugDescription key={norm(med.name)} info={info} name={med.name} />
          ) : (
            <p className="lookup" aria-live="polite">
              {lookup === 'loading' ? (
                'Looking it up…'
              ) : lookup === 'none' ? (
                'Not in the drug databases. You can still add it with your own details.'
              ) : lookup === 'failed' ? (
                "Couldn't reach the drug databases. You can still add it with your own details."
              ) : (
                !initial && norm(med.name).length < 3 && 'Start typing and Dosely fills in the strengths.'
              )}
            </p>
          )}
        </div>

        <div className={unknown ? 'form-grid form-grid-wide' : undefined}>
          <div className="field" role="group" aria-labelledby={`${uid}-dosage-label`}>
            <label id={`${uid}-dosage-label`} htmlFor={typeStrength ? `${uid}-dosage` : undefined}>
              Strength
            </label>
            {choices && (
              <div className="picks">
                {choices.map((c) => (
                  <button
                    key={c.text}
                    type="button"
                    className="pick"
                    aria-pressed={!other && c === chosen}
                    onClick={() => {
                      setOther(false);
                      update((m) => ({ ...m, dosage: c.dosage, form: c.form ?? m.form }));
                      runLookup(med.name, c.rxcui);
                    }}
                  >
                    {c.text}
                  </button>
                ))}
                <button
                  type="button"
                  className="pick"
                  aria-pressed={typeStrength}
                  onClick={() => {
                    setOther(true);
                    if (chosen) set('dosage', '');
                  }}
                >
                  Other
                </button>
              </div>
            )}
            {typeStrength && (
              <input
                id={`${uid}-dosage`}
                className="input"
                placeholder="e.g. 10 mg"
                maxLength={100}
                autoComplete="off"
                autoFocus={other}
                value={med.dosage}
                onChange={(e) => set('dosage', e.target.value)}
              />
            )}
          </div>
          {unknown && formField}
        </div>

        <ScheduleEditor value={med.schedule} savedStartDate={initial?.schedule.startDate} onChange={(s) => set('schedule', s)} />

        <div className="field">
          <label htmlFor={`${uid}-instr`}>Instructions</label>
          <input
            id={`${uid}-instr`}
            className="input"
            placeholder="e.g. Take with food"
            maxLength={2000}
            value={med.instructions ?? ''}
            onChange={(e) => set('instructions', e.target.value)}
          />
        </div>

        <div className="form-rows">
          <label className="form-row">
            <span>
              <strong>Remind me</strong>
              <span className="field-hint">At each dose time</span>
            </span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={med.notificationsEnabled}
              onChange={(e) => set('notificationsEnabled', e.target.checked)}
            />
          </label>
          <button
            type="button"
            className="form-row"
            aria-expanded={more}
            aria-controls={`${uid}-more`}
            onClick={() => {
              touched.current = true;
              setMore((o) => !o);
            }}
          >
            <span>
              <strong>More details</strong>
              <span className="field-hint">{unknown ? 'Amount' : 'Form, amount'}, supply, refill, prescriber, color, notes</span>
            </span>
            <Icon name="down" size={18} />
          </button>
          {more && (
            <div ref={animatesOut} className="stack form-more" id={`${uid}-more`}>
              <div className="form-grid">
                {!unknown && formField}
                <div className="field">
                  <label htmlFor={`${uid}-qty`}>Amount per dose</label>
                  <Stepper
                    id={`${uid}-qty`}
                    label="Amount per dose"
                    value={med.quantityPerDose}
                    min={0.25}
                    step={0.5}
                    optional
                    onChange={(n) => set('quantityPerDose', n)}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${uid}-supply`}>Supply on hand</label>
                  <input
                    id={`${uid}-supply`}
                    className="input"
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder="e.g. 30"
                    value={supply}
                    onChange={(e) => {
                      const text = e.target.value.replace(',', '.');
                      if (!/^\d{0,6}\.?\d*$/.test(text)) return;
                      setSupply(text);
                      set('supplyRemaining', /\d/.test(text) ? Number(text) : undefined);
                    }}
                  />
                </div>
                <div className="field">
                  <label id={`${uid}-refill-label`} htmlFor={`${uid}-refill`}>
                    Refill date
                  </label>
                  <DateField
                    id={`${uid}-refill`}
                    labelledBy={`${uid}-refill-label`}
                    value={med.refillDate}
                    empty="Not set"
                    clearLabel="No refill date"
                    onChange={(d) => set('refillDate', d)}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${uid}-prescriber`}>Prescriber</label>
                  <input
                    id={`${uid}-prescriber`}
                    className="input"
                    maxLength={200}
                    value={med.prescriber ?? ''}
                    onChange={(e) => set('prescriber', e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${uid}-pharmacy`}>Pharmacy</label>
                  <input
                    id={`${uid}-pharmacy`}
                    className="input"
                    maxLength={200}
                    value={med.pharmacy ?? ''}
                    onChange={(e) => set('pharmacy', e.target.value)}
                  />
                </div>
              </div>
              <div className="field">
                <span className="field-label" id={`${uid}-color`}>
                  Color
                </span>
                <div className="colors" role="radiogroup" aria-labelledby={`${uid}-color`}>
                  {MED_COLORS.map((c, i) => (
                    <label key={c} className="color" style={{ color: c }}>
                      <input
                        type="radio"
                        name={`${uid}-color`}
                        aria-label={COLOR_NAMES[i]}
                        checked={med.color === c}
                        onChange={() => set('color', c)}
                      />
                    </label>
                  ))}
                </div>
              </div>
              <div className="field">
                <label htmlFor={`${uid}-notes`}>Notes</label>
                <textarea
                  id={`${uid}-notes`}
                  className="input"
                  placeholder="Anything worth remembering"
                  maxLength={5000}
                  value={med.notes ?? ''}
                  onChange={(e) => set('notes', e.target.value)}
                />
              </div>
            </div>
          )}
        </div>

        {errorAlert}
        <div className="pane-foot form-foot">
          <p>
            <strong>{describeSchedule(med.schedule)}</strong>
            {initial && <span>Schedule changes apply from now on. Logged doses stay as they are.</span>}
          </p>
          <button type="submit" className="btn btn-primary btn-lg" disabled={!med.name.trim()}>
            {initial ? 'Save changes' : 'Add medication'}
          </button>
        </div>
      </form>
    </Pane>
  );
}
