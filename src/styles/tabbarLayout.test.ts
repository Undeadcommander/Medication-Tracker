import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Medication } from '../../shared/types';
import { MedForm } from '../components/MedForm';

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** Extract the bodies of all top-level `@media <query> { ... }` blocks with balanced braces. */
function mediaBlocks(css: string, query: string): string[] {
  const clean = stripComments(css);
  const out: string[] = [];
  const header = new RegExp(`@media\\s*${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{`, 'g');
  for (const m of clean.matchAll(header)) {
    let i = m.index! + m[0].length;
    let depth = 1;
    const start = i;
    while (i < clean.length && depth > 0) {
      if (clean[i] === '{') depth++;
      else if (clean[i] === '}') depth--;
      i++;
    }
    if (depth === 0) out.push(clean.slice(start, i - 1));
  }
  return out;
}

/** Extract all rule bodies whose selector list contains an exact selector match. */
function ruleBodies(css: string, selector: string): string[] {
  const clean = stripComments(css);
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  const target = norm(selector);
  const out: string[] = [];
  const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
  for (const m of clean.matchAll(ruleRe)) {
    const selectors = m[1]!.split(',').map(norm);
    if (selectors.includes(target)) out.push(m[2]!);
  }
  return out;
}

/** Evaluate `calc(max(Apx, Bpx + 1rem) + env(safe-area-inset-bottom))` for a given root font size and safe area. */
function evalClearancePx(expr: string, remPx: number, safeBottomPx: number): number {
  const m = expr.match(
    /calc\(\s*max\(\s*(\d+(?:\.\d+)?)px\s*,\s*(\d+(?:\.\d+)?)px\s*\+\s*(\d+(?:\.\d+)?)rem\s*\)\s*\+\s*env\(safe-area-inset-bottom\)\s*\)/,
  );
  expect(m, `expected calc(max(Apx, Bpx + Crem) + env(safe-area-inset-bottom)), got: ${expr}`).not.toBeNull();
  const fixedMin = Number(m![1]);
  const remBase = Number(m![2]);
  const remFactor = Number(m![3]);
  return Math.max(fixedMin, remBase + remFactor * remPx) + safeBottomPx;
}

describe('bottom tab bar layout on iOS standalone web apps', () => {
  const appCss = fs.readFileSync(path.resolve(__dirname, 'app.css'), 'utf8');
  const medCss = fs.readFileSync(path.resolve(__dirname, 'medication.css'), 'utf8');
  const wideBlocks = mediaBlocks(appCss, '(min-width: 1040px)');
  const narrowAppCss = mediaBlocks(appCss, '(max-width: 1039.98px)').join('\n');
  const narrowMedCss = mediaBlocks(medCss, '(max-width: 1039.98px)').join('\n');

  // Tabbar geometry: 1px border-top + 6px padding-top + max(58px, 30px icon + 3px gap + 1rem label) + 10px padding-bottom + safe-area.
  const tabbarHeight = (remPx: number, safeBottomPx: number) => 1 + 6 + Math.max(58, 33 + remPx) + 10 + safeBottomPx;

  it('pins .tabbar with position: fixed at the viewport bottom instead of sticky', () => {
    const rules = ruleBodies(appCss, '.tabbar');
    const baseRule = rules.find((r) => /position:/.test(r));
    expect(baseRule).toBeDefined();
    expect(baseRule).toMatch(/position:\s*fixed\s*;/);
    expect(baseRule).not.toMatch(/position:\s*sticky\s*;/);
    const hasInset = /inset:\s*auto\s+0\s+0(?:\s+0)?\s*;/.test(baseRule!);
    const hasEdges = /bottom:\s*0\s*;/.test(baseRule!) && /left:\s*0\s*;/.test(baseRule!) && /right:\s*0\s*;/.test(baseRule!);
    expect(hasInset || hasEdges).toBe(true);
    expect(baseRule).toMatch(/z-index:\s*15\s*;/);
    expect(baseRule).toMatch(/padding:[^;]*env\(safe-area-inset-bottom\)/);
  });

  it('hides .tabbar on desktop viewports (>= 1040px)', () => {
    expect(wideBlocks.length).toBeGreaterThan(0);
    const wideTabbar = ruleBodies(wideBlocks.join('\n'), '.tabbar');
    expect(wideTabbar.some((r) => /display:\s*none\s*;/.test(r))).toBe(true);
  });

  it('reserves sufficient content bottom padding and focus scroll-padding below 1040px at 100% and 200% text size', () => {
    const htmlRule = ruleBodies(narrowAppCss, 'html').join('\n');
    const varDecl = htmlRule.match(/--bar-clear:\s*([^;]+);/);
    expect(varDecl).not.toBeNull();
    const clearanceExpr = varDecl![1]!.trim();

    const contentRule = ruleBodies(narrowAppCss, '.app:has(> .tabbar) .content').join('\n');
    expect(contentRule).toMatch(/padding-bottom:\s*var\(--bar-clear\)\s*;/);

    const scrollPadDecl = htmlRule.match(/scroll-padding-bottom:\s*([^;]+);/);
    expect(scrollPadDecl).not.toBeNull();
    const scrollPadVal = scrollPadDecl![1]!.trim();

    for (const [remPx, safeBottomPx] of [
      [16, 0],
      [16, 34],
      [32, 0],
      [32, 34],
    ] as const) {
      const barH = tabbarHeight(remPx, safeBottomPx);
      const clearance = evalClearancePx(clearanceExpr, remPx, safeBottomPx);
      const scrollPad = scrollPadVal === 'var(--bar-clear)' ? clearance : evalClearancePx(scrollPadVal, remPx, safeBottomPx);

      // Content keeps at least 20px breathing room above the fixed bar.
      expect(clearance).toBeGreaterThanOrEqual(barH + 20);
      // Focused controls stay clear of the fixed bar, and within the scrollable clearance below popovers.
      expect(scrollPad).toBeGreaterThanOrEqual(barH + 15);
      expect(scrollPad).toBeLessThanOrEqual(clearance);
    }
  });

  it('adds a non-interactive ::after spacer below .popover on narrow viewports so picker footers clear the fixed bar', () => {
    const popoverRules = ruleBodies(medCss, '.popover').join('\n');
    expect(popoverRules).not.toMatch(/overflow:\s*(?:hidden|clip|auto|scroll)\s*;/);

    const spacerRule = ruleBodies(narrowMedCss, '.app:has(> .tabbar) .popover::after').join('\n');
    expect(spacerRule).toMatch(/content:\s*['"]['"]\s*;/);
    expect(spacerRule).toMatch(/position:\s*absolute\s*;/);
    expect(spacerRule).toMatch(/top:\s*(?:100%|calc\(100%\s*\+\s*1px\))\s*;/);
    expect(spacerRule).toMatch(/height:\s*var\(--bar-clear\)\s*;/);
    expect(spacerRule).toMatch(/pointer-events:\s*none\s*;/);
  });
});

// ---------- behavioral regression check for Change schedule -> Ends picker ----------

import { createFakeDoc as createSharedFakeDoc } from '../test/fakeDom';

const createFakeDom = (onScrollIntoView: (className: string, arg?: unknown) => void) =>
  createSharedFakeDoc({ onScrollIntoView });

describe('Change schedule -> Ends date picker popover behavior with .tabbar present', () => {
  let root: Root | null = null;

  afterEach(async () => {
    try {
      if (root) {
        await act(async () => root!.unmount());
      }
    } finally {
      root = null;
      vi.unstubAllGlobals();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it('opens the Ends popover inside .app with .tabbar, scrolls it into view, and clears the end date via "No end date"', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const scrollIntoView = vi.fn();
    const doc = createFakeDom(scrollIntoView);
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('innerHeight', 700);
    vi.stubGlobal('innerWidth', 768);
    vi.stubGlobal('addEventListener', (t: string, fn: (e: unknown) => void) => {
      if (!listeners.has(t)) listeners.set(t, new Set());
      listeners.get(t)!.add(fn);
    });
    vi.stubGlobal('removeEventListener', (t: string, fn: (e: unknown) => void) => {
      listeners.get(t)?.delete(fn);
    });
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal('getComputedStyle', () => ({}));
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('HTMLElement', function () {});
    vi.stubGlobal('HTMLIFrameElement', function () {});
    vi.stubGlobal('Element', function () {});
    vi.stubGlobal('Node', function () {});

    const mount = doc.createElement('div');
    doc.body.appendChild(mount);

    const med: Medication = {
      id: 'm1',
      name: 'Lisinopril',
      dosage: '10 mg',
      form: 'Tablet',
      quantityPerDose: 1,
      color: '#2563eb',
      schedule: { preset: 'daily', useSpecificTimes: true, times: ['08:00'], startDate: '2026-01-01', endDate: '2026-12-31' },
      notificationsEnabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    root = createRoot(mount as unknown as Element);
    await act(async () => {
      root!.render(
        React.createElement(
          'div',
          { className: 'app' },
          React.createElement(
            'main',
            { className: 'content is-open', 'data-show': 'main' },
            React.createElement(MedForm, {
              initial: med,
              scheduleOnly: true,
              logs: [],
              existingCount: 1,
              onSave: () => {},
              onClose: () => {},
            }),
          ),
          React.createElement('nav', { className: 'tabbar', 'aria-label': 'Main' }),
        ),
      );
    });

    const appEl = mount.querySelector('.app');
    expect(appEl?.children.some((c) => c.className.split(/\s+/).includes('tabbar'))).toBe(true);

    // Find the Ends DateField opener button.
    const endsOpener = mount
      .querySelectorAll('button')
      .find((b) => b.hasAttribute('data-opener') && b.getAttribute('aria-labelledby')?.includes('-end-label'));
    expect(endsOpener).toBeDefined();
    expect(endsOpener!.textContent).not.toContain('Never');

    await act(async () => {
      endsOpener!.click();
    });

    // The opened picker lives in .popover inside .app (matching `.app:has(> .tabbar) .popover::after`).
    const popover = appEl!.querySelector('.popover');
    expect(popover).not.toBeNull();
    expect(scrollIntoView).toHaveBeenCalledWith('popover', { block: 'nearest', inline: 'nearest' });

    const clearBtn = popover!.querySelector('.cal-clear');
    expect(clearBtn).not.toBeNull();
    expect(clearBtn!.textContent).toBe('No end date');

    await act(async () => {
      clearBtn!.click();
    });

    expect(appEl!.querySelector('.popover')).toBeNull();
    expect(endsOpener!.textContent).toContain('Never');
  });
});
