import type { CSSProperties, ReactNode } from 'react';

/**
 * Medication icons. The shape follows the medication's form ("Tablet", "Extended-release tablet",
 * "Pen injection"…) and the color is the one saved with it. A form Dosely can't place gets a circle
 * with the name's first letter, never a guessed shape.
 *
 * Each sits in a 44 x 44 box. Its shades (c color, l light, d dark, s shine) are worked out in CSS
 * (.med-icon in app.css), so they follow light and dark mode.
 */
const SHAPES: Record<string, ReactNode> = {
  tablet: (
    <>
      <circle className="c" cx="22" cy="22" r="14" />
      <path className="d" d="M20.9 8.04a14 14 0 012.2 0v27.92a14 14 0 01-2.2 0z" />
    </>
  ),
  softgel: (
    <>
      <ellipse className="c" cx="22" cy="22" rx="18" ry="12" />
      <circle className="s" cx="16" cy="17.5" r="4" />
    </>
  ),
  capsule: (
    <>
      <path className="c" d="M22 13H10a9 9 0 000 18h12z" />
      <path className="l" d="M22 13h12a9 9 0 010 18H22z" />
    </>
  ),
  syringe: (
    <g transform="rotate(-45 22 22)">
      <path className="d" d="M0 15a2 2 0 012 2v10a2 2 0 01-4 0V17a2 2 0 012-2zM1 20.25h10v3.5H1zM11.25 13A1.75 1.75 0 0113 14.75v14.5a1.75 1.75 0 01-3.5 0v-14.5A1.75 1.75 0 0111.25 13zM34.5 19.25H38v5.5h-3.5zM37.5 21H46a1 1 0 010 2h-8.5z" />
      <path className="l" d="M13 16h9v12h-9z" />
      <path className="c" d="M20 16h12a2.5 2.5 0 012.5 2.5v7A2.5 2.5 0 0132 28H20z" />
    </g>
  ),
  inhaler: (
    <>
      <path className="l" d="M13 6a2.5 2.5 0 012.5-2.5h7A2.5 2.5 0 0125 6v8H13z" />
      <path className="c" d="M10 15a3 3 0 013-3h12a3 3 0 013 3v11.5h6V40H15a5 5 0 01-5-5z" />
      <rect className="d" x="32" y="24.5" width="5" height="16.5" rx="2" />
    </>
  ),
  patch: (
    <>
      <path className="l" d="M13 5.5h18a7.5 7.5 0 017.5 7.5v15L28 38.5H13A7.5 7.5 0 015.5 31V13A7.5 7.5 0 0113 5.5z" />
      <path className="d" d="M38.5 28H31a3 3 0 00-3 3v7.5z" />
      <rect className="c" x="11.5" y="11.5" width="19" height="15" rx="4" />
      <path className="dots" d="M16.5 16.5h0M21 16.5h0M25.5 16.5h0M16.5 21.5h0M21 21.5h0M25.5 21.5h0" />
    </>
  ),
  tube: (
    <>
      <path className="d" d="M9.5 3h25A1.5 1.5 0 0136 4.5v2A1.5 1.5 0 0134.5 8h-25A1.5 1.5 0 018 6.5v-2A1.5 1.5 0 019.5 3zM17 33h10a2 2 0 012 2v4a2 2 0 01-2 2H17a2 2 0 01-2-2v-4a2 2 0 012-2z" />
      <path className="c" d="M9.5 8h25L31 32H13z" />
      <path className="l" d="M11.1 16h21.8l-1.3 9H12.4z" />
    </>
  ),
  drop: (
    <>
      <path className="c" d="M22 4c6.5 8.2 12 14.2 12 22a12 12 0 01-24 0C10 18.2 15.5 12.2 22 4z" />
      <path className="shine" d="M15.5 26a6.5 6.5 0 006.5 6.5" />
    </>
  ),
  spray: (
    <>
      <path className="l" d="M12.5 6a3.5 3.5 0 017 0v8h-7z" />
      <rect className="d" x="4.5" y="13" width="23" height="5.5" rx="2" />
      <path className="c" d="M7 20h18v16a5 5 0 01-5 5h-8a5 5 0 01-5-5z" />
      <path className="l" d="M7 25h18v9H7z" />
      <path className="mist" d="M26 6.5h0M33 3.5h0M33 10h0M40 6.5h0" />
    </>
  ),
  bottle: (
    <>
      <rect className="d" x="14.5" y="3" width="15" height="7.5" rx="2" />
      <path className="c" d="M17 12h10v1.5c4.5 1 7 4 7 8V36a5 5 0 01-5 5H15a5 5 0 01-5-5V21.5c0-4 2.5-7 7-8z" />
      <path className="l" d="M10 22.5h24v11H10z" />
    </>
  ),
};

/** Checked in order: "Softgel" and "Softgel capsule" before capsule and gel. */
const KINDS: [RegExp, string][] = [
  [/tablet/i, 'tablet'],
  [/softgel/i, 'softgel'],
  [/capsule/i, 'capsule'],
  [/inject/i, 'syringe'],
  [/inhaler/i, 'inhaler'],
  [/patch/i, 'patch'],
  [/cream|ointment|gel|lotion/i, 'tube'],
  [/drops/i, 'drop'],
  [/spray/i, 'spray'],
  [/liquid|suspension|solution|syrup|elixir/i, 'bottle'],
];

/** The icon shape for a medication form, or 'letter' when it isn't one Dosely knows. */
export function medIconKind(form: string | undefined): string {
  return KINDS.find(([re]) => re.test(form ?? ''))?.[1] ?? 'letter';
}

/** The letter shown when the form has no shape: the name's first letter or digit. */
export function medIconLetter(name: string): string {
  return (name.match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase();
}

export function MedIcon({ form, color, name, size = 44 }: { form?: string; color: string; name: string; size?: number }) {
  const kind = medIconKind(form);
  return (
    <svg className="med-icon" width={size} height={size} viewBox="0 0 44 44" style={{ '--med': color } as CSSProperties} aria-hidden>
      {SHAPES[kind] ?? (
        <>
          <circle className="ring" cx="22" cy="22" r="14.8" />
          <text x="22" y="28" textAnchor="middle">
            {medIconLetter(name)}
          </text>
        </>
      )}
    </svg>
  );
}
