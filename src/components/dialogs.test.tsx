import React, { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PreparedKeyChange, SyncHandle, SyncStatus } from '../lib/sync';
import { encryptVault, loadStrengthChecker } from '../lib/vault';

vi.hoisted(() => {
  (globalThis as Record<string, unknown>).location = {
    href: 'http://localhost/',
    search: '',
    pathname: '/',
    hostname: 'localhost',
    protocol: 'http:',
  };
});

// The strength checker (zxcvbn) is loaded lazily from this module: the first test below makes the first
// load fail, then holds the second, to check the dialog accepts nothing meanwhile.
const strengthEngine = vi.hoisted(() => ({ failNext: true, gate: Promise.resolve() as Promise<unknown> }));
vi.mock('../lib/strengthEngine', async (importOriginal) => {
  if (strengthEngine.failNext) {
    strengthEngine.failNext = false;
    throw new Error('Failed to fetch dynamically imported module');
  }
  await strengthEngine.gate;
  return importOriginal<typeof import('../lib/strengthEngine')>();
});

// Decrypting a backup is under the test's control (see the import describe below).
const vaultCtl = vi.hoisted(() => ({
  decrypts: [] as { resolve: (d: unknown) => void }[],
  nextRead: null as Promise<unknown> | null,
}));
vi.mock('../lib/vault', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/vault')>();
  return {
    ...real,
    encryptVault: vi.fn(real.encryptVault),
    readVaultFile: vi.fn(async (f: { name: string }) => {
      if (vaultCtl.nextRead) {
        const p = vaultCtl.nextRead;
        vaultCtl.nextRead = null;
        return p;
      }
      return { file: f.name };
    }),
    decryptVault: vi.fn(() => new Promise((resolve) => vaultCtl.decrypts.push({ resolve }))),
  };
});

const pushCtl = vi.hoisted(() => ({
  state: 'default' as 'default' | 'granted' | 'subscribed' | 'denied',
  enableResult: 'default' as 'default' | 'granted' | 'subscribed' | 'denied',
}));
vi.mock('../lib/push', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/push')>();
  return {
    ...real,
    getPushState: vi.fn(async () => pushCtl.state),
    enablePush: vi.fn(async () => pushCtl.enableResult),
  };
});

vi.mock('../lib/account', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/account')>();
  return {
    ...real,
    deleteAccount: vi.fn(real.deleteAccount),
    signOutAndClear: vi.fn(real.signOutAndClear),
  };
});

import { deleteAccount, signOutAndClear, type DeleteResult } from '../lib/account';
import { DeleteAccountDialog } from './DeleteAccountDialog';
import { ExportImportDialog } from './ExportImportDialog';
import { MedForm } from './MedForm';
import { MedicationNameInput } from './MedicationNameInput';
import * as lookup from '../lib/drugLookup';
import { NotificationSettings } from './NotificationSettings';
import { SyncEncryptionDialog } from './SyncEncryptionDialog';
import { SignOutDialog } from './SignOutDialog';
import { loadingPane, onDemand } from './lazyDialogs';
import { createFakeDoc, walkEls, type FakeDoc, type FakeEl } from '../test/fakeDom';

let fakeDoc: FakeDoc;
let root: Root | null = null;

function reactProps(el: FakeEl): Record<string, (e: unknown) => void> {
  const k = Object.keys(el).find((key) => key.startsWith('__reactProps$'));
  if (!k) throw new Error(`no React props on ${el.tagName}`);
  return (el as unknown as Record<string, Record<string, (e: unknown) => void>>)[k]!;
}

const buttons = (label: string) =>
  walkEls(fakeDoc.documentElement, (el) => el.tagName === 'BUTTON' && el.textContent.trim() === label);

beforeEach(() => {
  fakeDoc = createFakeDoc();
  const rootDiv = fakeDoc.createElement('div');
  rootDiv.setAttribute('id', 'root');
  fakeDoc.body.appendChild(rootDiv);
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('document', fakeDoc);
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('HTMLElement', function () {});
  vi.stubGlobal('HTMLIFrameElement', function () {});
  vi.stubGlobal('Element', function () {});
  vi.stubGlobal('Node', function () {});
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  vi.unstubAllGlobals();
});

// Keep this describe first in the file: it needs the strength checker not to have loaded yet.
describe('passphrase strength check while loading (A)', () => {
  it('accepts nothing (sync dialog and export dialog) while the checker loads or when it cannot load, and rates once it has', async () => {
    const PHRASE = 'correct horse battery staple';
    const prepareSetup = vi.fn();
    const controls = { prepareSetup } as unknown as SyncHandle;
    const unmount = async () => {
      await act(async () => root!.unmount());
      root = null;
    };
    const render = async (el: React.ReactElement) => {
      root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
      await act(async () => root!.render(el));
    };
    const submit = () => walkEls(fakeDoc.body, (el) => el.tagName === 'BUTTON' && el.getAttribute('type') === 'submit')[0]!;
    const form = () => walkEls(fakeDoc.body, (el) => el.tagName === 'FORM')[0]!;
    /** Type the passphrase into the first two inputs (passphrase, confirm). */
    const type = async (value: string) => {
      const own = buttons("I'll choose my own")[0];
      if (own) await act(async () => own.click());
      const inputs = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT');
      await act(async () => {
        reactProps(inputs[0]!).onChange({ target: { value } });
        reactProps(inputs[1]!).onChange({ target: { value } });
      });
    };
    const trySubmit = async () => {
      await act(async () => {
        void reactProps(form()).onSubmit({ preventDefault() {} });
      });
    };
    const text = () => fakeDoc.body.textContent;
    const syncDialog = () =>
      React.createElement(SyncEncryptionDialog, {
        inline: true,
        status: { state: 'setup', lock: 'needs-setup', cloudLoaded: false },
        controls,
        onClose: () => {},
      });
    const exportDialog = () =>
      React.createElement(ExportImportDialog, { data: { version: 1, medications: [], doseLogs: [] }, onImport: () => {}, onClose: () => {} });

    // 1. Sync dialog: the first load fails (offline): an error with Retry, and nothing can be submitted.
    await render(syncDialog());
    await type(PHRASE);
    expect(text()).toContain("Couldn't load the passphrase strength check");
    expect(submit().hasAttribute('disabled')).toBe(true);
    await trySubmit();
    expect(prepareSetup).not.toHaveBeenCalled();
    await unmount();

    // 2. Export dialog, loading fails again: the same.
    strengthEngine.failNext = true;
    await render(exportDialog());
    await type(PHRASE);
    expect(text()).toContain("Couldn't load the passphrase strength check");
    expect(submit().hasAttribute('disabled')).toBe(true);

    // 3. Retry, and the load is slow: "Checking strength…", still nothing accepted.
    let release!: () => void;
    strengthEngine.gate = new Promise<void>((r) => (release = r));
    await act(async () => buttons('Retry')[0]!.click());
    expect(text()).toContain('Checking strength…');
    expect(text()).not.toContain("Couldn't load the passphrase strength check");
    expect(submit().hasAttribute('disabled')).toBe(true);
    await unmount();

    // 4. Sync dialog while that load is still going: the same.
    await render(syncDialog());
    await type(PHRASE);
    expect(text()).toContain('Checking strength…');
    expect(submit().hasAttribute('disabled')).toBe(true);
    await trySubmit();
    expect(prepareSetup).not.toHaveBeenCalled();

    // 5. Loaded: rated, and now it can be submitted.
    await act(async () => {
      release();
      await loadStrengthChecker();
    });
    expect(text()).toContain('Strong');
    expect(text()).not.toContain('Checking strength…');
    expect(submit().hasAttribute('disabled')).toBe(false);
    await unmount();
    await render(exportDialog());
    await type(PHRASE);
    expect(text()).toContain('Strong');
    expect(submit().hasAttribute('disabled')).toBe(false);
  });
});

describe('SyncEncryptionDialog regressions', () => {
  beforeAll(() => loadStrengthChecker());
  const unlockedStatus: SyncStatus = { state: 'synced', lock: 'unlocked', cloudLoaded: true };
  const lockedStatus: SyncStatus = { state: 'locked', lock: 'locked', cloudLoaded: false };
  const setupStatus: SyncStatus = { state: 'setup', lock: 'needs-setup', cloudLoaded: false };

  it('D2: disables Cancel on reset view while prepareReset is running', async () => {
    let resolveReset!: (v: PreparedKeyChange) => void;
    const controls = {
      prepareReset: vi.fn(
        () =>
          new Promise<PreparedKeyChange>((r) => {
            resolveReset = r;
          }),
      ),
    } as unknown as SyncHandle;
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(SyncEncryptionDialog, {
          inline: true,
          status: lockedStatus,
          controls,
          onClose: () => {},
        }),
      ),
    );
    await act(async () => buttons('Lost both? Start over')[0]!.click());
    await act(async () => buttons("I'll choose my own")[0]!.click());
    const inputs = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT');
    await act(async () => {
      reactProps(inputs[0]!).onChange({ target: { value: 'correct-horse-battery-staple' } });
      reactProps(inputs[1]!).onChange({ target: { value: 'correct-horse-battery-staple' } });
      reactProps(inputs[2]!).onChange({ target: { value: 'RESET' } });
    });
    const form = walkEls(fakeDoc.body, (el) => el.tagName === 'FORM')[0]!;
    await act(async () => {
      void reactProps(form).onSubmit({ preventDefault() {} });
    });
    expect(fakeDoc.body.textContent).toContain('Creating new keys…');
    const cancelBtn = buttons('Cancel')[0]!;
    expect(cancelBtn.hasAttribute('disabled')).toBe(true);
    await act(async () => cancelBtn.click());
    expect(fakeDoc.body.textContent).toContain('Start over with new keys');
    expect(fakeDoc.body.textContent).not.toContain('Unlock cloud sync');

    await act(async () => {
      resolveReset({ recoveryKey: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG', finish: async () => {} });
    });
    expect(fakeDoc.body.textContent).toContain('Save your recovery key');
  });

  it('D2: disables Not now during passphrase change on recovered view and setup', async () => {
    let resolveChange!: () => void;
    const changeControls = {
      changePassphrase: vi.fn(
        () =>
          new Promise<void>((r) => {
            resolveChange = r;
          }),
      ),
    } as unknown as SyncHandle;
    const onCloseRecovered = vi.fn();
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(SyncEncryptionDialog, {
          status: unlockedStatus,
          controls: changeControls,
          initialView: 'recovered',
          onClose: onCloseRecovered,
        }),
      ),
    );
    await act(async () => buttons("I'll choose my own")[0]!.click());
    let inputs = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT');
    await act(async () => {
      reactProps(inputs[0]!).onChange({ target: { value: 'correct-horse-battery-staple' } });
      reactProps(inputs[1]!).onChange({ target: { value: 'correct-horse-battery-staple' } });
    });
    let form = walkEls(fakeDoc.body, (el) => el.tagName === 'FORM')[0]!;
    await act(async () => {
      void reactProps(form).onSubmit({ preventDefault() {} });
    });
    expect(fakeDoc.body.textContent).toContain('Changing passphrase…');
    const recoveredNotNow = buttons('Not now')[0]!;
    expect(recoveredNotNow.hasAttribute('disabled')).toBe(true);
    await act(async () => recoveredNotNow.click());
    expect(onCloseRecovered).not.toHaveBeenCalled();
    await act(async () => resolveChange());
    expect(fakeDoc.body.textContent).toContain('Passphrase changed.');

    let resolveSetup!: (v: PreparedKeyChange) => void;
    const setupControls = {
      prepareSetup: vi.fn(
        () =>
          new Promise<PreparedKeyChange>((r) => {
            resolveSetup = r;
          }),
      ),
    } as unknown as SyncHandle;
    const onCloseSetup = vi.fn();
    await act(async () => root!.unmount());
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(SyncEncryptionDialog, {
          status: setupStatus,
          controls: setupControls,
          onClose: onCloseSetup,
        }),
      ),
    );
    await act(async () => buttons("I'll choose my own")[0]!.click());
    inputs = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT');
    await act(async () => {
      reactProps(inputs[0]!).onChange({ target: { value: 'correct-horse-battery-staple' } });
      reactProps(inputs[1]!).onChange({ target: { value: 'correct-horse-battery-staple' } });
    });
    form = walkEls(fakeDoc.body, (el) => el.tagName === 'FORM')[0]!;
    await act(async () => {
      void reactProps(form).onSubmit({ preventDefault() {} });
    });
    expect(fakeDoc.body.textContent).toContain('Creating your keys…');
    const setupNotNow = buttons('Not now')[0]!;
    expect(setupNotNow.hasAttribute('disabled')).toBe(true);
    await act(async () => setupNotNow.click());
    expect(onCloseSetup).not.toHaveBeenCalled();
    await act(async () => {
      resolveSetup({ recoveryKey: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG', finish: async () => {} });
    });
    expect(fakeDoc.body.textContent).toContain('Save your recovery key');
  });

  it('D2: late result after abandoning an operation does not fire post-await callbacks', async () => {
    let resolveForget!: () => void;
    const controls = {
      forgetKey: vi.fn(
        () =>
          new Promise<void>((r) => {
            resolveForget = r;
          }),
      ),
    } as unknown as SyncHandle;
    const onClose = vi.fn();
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(SyncEncryptionDialog, {
          status: unlockedStatus,
          controls,
          onClose,
        }),
      ),
    );
    await act(async () => buttons('Forget key on this device')[0]!.click());
    await act(async () => {
      buttons('Yes, forget the key')[0]!.click();
    });
    expect(fakeDoc.body.textContent).toContain('Forgetting…');

    await act(async () => root!.unmount());
    root = null;

    await act(async () => {
      resolveForget();
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('D2: inline recovery-key unlock calls onUnlocked("recovered") even if unmounted before resolve, and inline passphrase unlock calls onUnlocked(null)', async () => {
    let resolveRecoveryUnlock!: () => void;
    const recoveryControls = {
      unlock: vi.fn(
        () =>
          new Promise<void>((r) => {
            resolveRecoveryUnlock = r;
          }),
      ),
    } as unknown as SyncHandle;
    const onUnlockedRecovery = vi.fn();
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(SyncEncryptionDialog, {
          inline: true,
          status: lockedStatus,
          controls: recoveryControls,
          onUnlocked: onUnlockedRecovery,
          onClose: () => {},
        }),
      ),
    );
    await act(async () => buttons('Forgot it? Use your recovery key')[0]!.click());
    const recoveryInput = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT')[0]!;
    await act(async () => {
      reactProps(recoveryInput).onChange({ target: { value: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG' } });
    });
    const recoveryForm = walkEls(fakeDoc.body, (el) => el.tagName === 'FORM')[0]!;
    await act(async () => {
      void reactProps(recoveryForm).onSubmit({ preventDefault() {} });
    });
    expect(fakeDoc.body.textContent).toContain('Unlocking…');
    expect(recoveryControls.unlock).toHaveBeenCalledWith('AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG', 'recovery');

    await act(async () => root!.unmount());
    root = null;

    await act(async () => {
      resolveRecoveryUnlock();
    });
    expect(onUnlockedRecovery).toHaveBeenCalledTimes(1);
    expect(onUnlockedRecovery).toHaveBeenCalledWith('recovered');

    let resolvePassphraseUnlock!: () => void;
    const passControls = {
      unlock: vi.fn(
        () =>
          new Promise<void>((r) => {
            resolvePassphraseUnlock = r;
          }),
      ),
    } as unknown as SyncHandle;
    const onUnlockedPass = vi.fn();
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(SyncEncryptionDialog, {
          inline: true,
          status: lockedStatus,
          controls: passControls,
          onUnlocked: onUnlockedPass,
          onClose: () => {},
        }),
      ),
    );
    const passInput = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT')[0]!;
    await act(async () => {
      reactProps(passInput).onChange({ target: { value: 'correct-horse-battery-staple' } });
    });
    const passForm = walkEls(fakeDoc.body, (el) => el.tagName === 'FORM')[0]!;
    await act(async () => {
      void reactProps(passForm).onSubmit({ preventDefault() {} });
    });
    expect(passControls.unlock).toHaveBeenCalledWith('correct-horse-battery-staple', 'passphrase');
    await act(async () => {
      resolvePassphraseUnlock();
    });
    expect(onUnlockedPass).toHaveBeenCalledTimes(1);
    expect(onUnlockedPass).toHaveBeenCalledWith(null);
  });

  it('keeps the passphrase on screen while it is being used: a backup or key never gets another one than shown', async () => {
    const phrase = () => walkEls(fakeDoc.body, (el) => el.tagName === 'CODE')[0]!.textContent;
    const submitForm = () =>
      act(async () => {
        void reactProps(walkEls(fakeDoc.body, (el) => el.tagName === 'FORM')[0]!).onSubmit({ preventDefault() {} });
      });
    const expectFixed = async (used: string) => {
      for (const label of ['Try different words', 'Choose my own instead']) {
        const button = buttons(label)[0]!;
        expect(button.hasAttribute('disabled'), label).toBe(true);
        await act(async () => reactProps(button).onClick({}));
        expect(phrase(), label).toBe(used);
      }
    };

    // A backup file.
    let finishEncrypting!: (e: Error) => void;
    const encrypt = vi.mocked(encryptVault).mockReturnValueOnce(new Promise((_, reject) => (finishEncrypting = reject)));
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(ExportImportDialog, {
          data: { medications: [], doseLogs: [] } as never,
          onImport: () => {},
          onClose: () => {},
        }),
      ),
    );
    await act(async () => buttons('Generate one for me')[0]!.click());
    const forFile = phrase();
    await submitForm();
    expect(encrypt.mock.calls[0]![1]).toBe(forFile);
    await expectFixed(forFile);
    await act(async () => finishEncrypting(new Error('x')));
    expect(buttons('Try different words')[0]!.hasAttribute('disabled')).toBe(false);
    await act(async () => root!.unmount());

    // The sync passphrase.
    const changePassphrase = vi.fn(() => new Promise<void>(() => {}));
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(SyncEncryptionDialog, {
          status: unlockedStatus,
          controls: { changePassphrase } as unknown as SyncHandle,
          initialView: 'recovered',
          onClose: () => {},
        }),
      ),
    );
    await act(async () => buttons('Generate one for me')[0]!.click());
    const forSync = phrase();
    await submitForm();
    expect(changePassphrase).toHaveBeenCalledWith(forSync);
    await expectFixed(forSync);
  });

  it('does not carry a passphrase started in setup into another view', async () => {
    const show = (status: unknown) =>
      act(async () =>
        root!.render(
          React.createElement(SyncEncryptionDialog, { status: status as typeof lockedStatus, controls: {} as SyncHandle, onClose: () => {} }),
        ),
      );
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await show({ ...lockedStatus, lock: 'needs-setup' });
    await act(async () => buttons('Generate one for me')[0]!.click());
    await show(lockedStatus); // another device finished setting up
    await act(async () => buttons('Lost both? Start over')[0]!.click());
    expect(buttons('Generate one for me')).toHaveLength(1);
    expect(walkEls(fakeDoc.body, (el) => el.tagName === 'CODE')).toHaveLength(0);
  });

  it('offers a generated passphrase first, and accepts only a strong one of your own', async () => {
    const controls = { changePassphrase: vi.fn(async () => {}) } as unknown as SyncHandle;
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(React.createElement(SyncEncryptionDialog, { status: unlockedStatus, controls, onClose: () => {} })),
    );
    await act(async () => buttons('Change')[0]!.click());
    const inputs = () => walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT');
    const submit = () => buttons('Change passphrase')[0]!;
    const text = () => fakeDoc.body.textContent;
    const phrase = () => walkEls(fakeDoc.body, (el) => el.tagName === 'CODE')[0]!.textContent;
    expect(inputs()).toHaveLength(0);
    expect(submit().hasAttribute('disabled')).toBe(true);

    await act(async () => buttons('Generate one for me')[0]!.click());
    const first = phrase();
    expect(first.split('-')).toHaveLength(6);
    expect(submit().hasAttribute('disabled')).toBe(false);
    await act(async () => buttons('Try different words')[0]!.click());
    expect(phrase()).not.toBe(first);

    // Switching to one's own starts empty: the generated one isn't kept behind the dots.
    await act(async () => buttons('Choose my own instead')[0]!.click());
    expect(inputs()).toHaveLength(2);
    expect(submit().hasAttribute('disabled')).toBe(true);
    const type = async (value: string, confirm = value) =>
      act(async () => {
        reactProps(inputs()[0]!).onChange({ target: { value } });
        reactProps(inputs()[1]!).onChange({ target: { value: confirm } });
      });
    for (const [value, level, advice] of [
      ['monkey', 'Too easy to guess', 'Use at least 12 characters (6 more).'],
      ['owl rug jam', 'Too easy to guess', 'Use at least 12 characters (1 more).'],
      ['Michael-1987', 'Too easy to guess', 'Names, dates and swapped letters'],
      ['dog1 dog2 dog3 dog4', 'Too easy to guess', 'These words repeat or follow a pattern.'],
      ['purple monkey', 'Almost there', 'Add another unrelated word.'],
    ] as const) {
      await type(value);
      expect(text(), value).toContain(level);
      expect(text(), value).toContain(advice);
      expect(submit().hasAttribute('disabled'), value).toBe(true);
    }
    await type('green table lamp', 'green table lamb');
    expect(text()).toContain('The two passphrases do not match.');
    expect(submit().hasAttribute('disabled')).toBe(true);
    await type('green table lamp');
    expect(text()).toContain('Strong');
    expect(submit().hasAttribute('disabled')).toBe(false);
  });

  it('D3: resets generated passphrase box and Copy button after changing passphrase', async () => {
    const controls = {
      changePassphrase: vi.fn(async () => {}),
    } as unknown as SyncHandle;
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(SyncEncryptionDialog, {
          status: unlockedStatus,
          controls,
          onClose: () => {},
        }),
      ),
    );
    await act(async () => buttons('Change')[0]!.click());
    await act(async () => buttons('Generate one for me')[0]!.click());
    expect(fakeDoc.body.textContent).toContain('Save it now in a password manager');
    const code = walkEls(fakeDoc.body, (el) => el.tagName === 'CODE' && el.className.includes('ei-generated-text'))[0];
    expect(code).toBeDefined();
    expect(code!.textContent.length).toBeGreaterThan(10);
    expect(buttons('Copy')).toHaveLength(1);

    const form = walkEls(fakeDoc.body, (el) => el.tagName === 'FORM')[0]!;
    await act(async () => reactProps(form).onSubmit({ preventDefault() {} }));
    expect(controls.changePassphrase).toHaveBeenCalledTimes(1);
    expect(fakeDoc.body.textContent).toContain('Passphrase changed.');
    expect(walkEls(fakeDoc.body, (el) => el.tagName === 'CODE' && el.className.includes('ei-generated-text'))).toHaveLength(0);
    expect(buttons('Copy')).toHaveLength(0);
  });
});

describe('SignOutDialog regressions', () => {
  it('D4: hides medication names on the commit where locked flips to true before useEffect runs', async () => {
    const sync = {
      flushAll: vi.fn(async () => ({
        ok: false as const,
        reason: 'offline' as const,
        pending: { medications: ['Lisinopril'], deletedMedications: 0, doseLogs: 2, refused: 0 },
      })),
    } as unknown as SyncHandle;
    const el = (locked: boolean) =>
      React.createElement(SignOutDialog, {
        user: { id: 'firebase:u1', name: 'Ada', provider: 'google' },
        sync,
        locked,
        applyPendingTakes: async () => ({ applied: 0, waiting: 0 }),
        onUnlock: () => {},
        onSignedOut: () => {},
        onClose: () => {},
      });
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () => root!.render(el(false)));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(fakeDoc.body.textContent).toContain('Lisinopril');

    // flushSync commits synchronously without running passive useEffects yet
    flushSync(() => root!.render(el(true)));
    expect(fakeDoc.body.textContent).not.toContain('Lisinopril');
    expect(fakeDoc.body.textContent).toContain('3 changes made on this device (unlock cloud sync to see them)');

    // Keeping the useEffect ensures names stay stripped even if locked flips back to false
    await act(async () => root!.render(el(false)));
    expect(fakeDoc.body.textContent).not.toContain('Lisinopril');
  });

  it('calls onSignedOut with result.problem and shows no error dialog when signOutAndClear resolves signed-out with a problem (#2)', async () => {
    vi.mocked(signOutAndClear).mockResolvedValueOnce({ status: 'signed-out', problem: 'X' });
    const onSignedOut = vi.fn();
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(SignOutDialog, {
          user: { id: 'firebase:u1', name: 'Ada', provider: 'google' },
          sync: {} as SyncHandle,
          applyPendingTakes: async () => ({ applied: 0, waiting: 0 }),
          onUnlock: () => {},
          onSignedOut,
          onClose: () => {},
        }),
      ),
    );
    await act(async () => new Promise((r) => setTimeout(r, 20)));

    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(onSignedOut).toHaveBeenCalledWith('X');
    expect(buttons('Close')).toHaveLength(0);
    expect(walkEls(fakeDoc.body, (el) => el.className.includes('alert-error'))).toHaveLength(0);
  });
});

describe('ExportImportDialog import (B2)', () => {
  const backup = (name: string) =>
    ({ version: 1, medications: [{ id: 'm1', name, dosage: '1 mg', color: '#000', schedule: {}, createdAt: '', updatedAt: '' }], doseLogs: [] });

  async function setup() {
    vaultCtl.decrypts.length = 0;
    const onImport = vi.fn();
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(React.createElement(ExportImportDialog, { data: { version: 1, medications: [], doseLogs: [] }, onImport, onClose: () => {} })),
    );
    await act(async () => walkEls(fakeDoc.body, (el) => el.getAttribute('role') === 'tab' && el.textContent.trim() === 'Import')[0]!.click());
    const fileInput = () => walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT' && el.id.endsWith('imp-file'))[0]!;
    const passInput = () => walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT' && el.id.endsWith('imp-pass'))[0]!;
    const pick = async (name: string) =>
      act(async () => reactProps(fileInput()).onChange({ target: { files: [{ name }] } }));
    const type = async (value: string) => act(async () => reactProps(passInput()).onChange({ target: { value } }));
    const submit = async () =>
      act(async () => {
        void reactProps(walkEls(fakeDoc.body, (el) => el.tagName === 'FORM' && el.id.endsWith('import-form'))[0]!).onSubmit({ preventDefault() {} });
      });
    return { onImport, pick, type, submit };
  }

  it('a result for the old passphrase is dropped when the passphrase changes while decrypting', async () => {
    const t = await setup();
    await t.pick('a.medvault');
    await t.type('old passphrase');
    await t.submit();
    expect(fakeDoc.body.textContent).toContain('Decrypting…');
    await t.type('new passphrase'); // changed while decrypting
    await act(async () => vaultCtl.decrypts[0]!.resolve(backup('Stale')));
    expect(fakeDoc.body.textContent).not.toContain('Decrypted successfully');
    expect(fakeDoc.body.textContent).not.toContain('Decrypting…');
    expect(fakeDoc.body.textContent).not.toContain('This backup contains');
  });

  it('a result for the old file is dropped when another file is chosen while decrypting', async () => {
    const t = await setup();
    await t.pick('a.medvault');
    await t.type('pass phrase');
    await t.submit();
    await t.pick('b.medvault'); // another file while decrypting
    await act(async () => vaultCtl.decrypts[0]!.resolve(backup('Stale')));
    expect(fakeDoc.body.textContent).not.toContain('Decrypted successfully');
    expect(fakeDoc.body.textContent).toContain('b.medvault');
    // A fresh decryption of the new file works and shows its own result.
    await t.submit();
    await act(async () => vaultCtl.decrypts[1]!.resolve(backup('Fresh')));
    expect(fakeDoc.body.textContent).toContain('Decrypted successfully');
  });
});

describe('DeleteAccountDialog regressions (#12)', () => {
  it('ignores deleteAccount result and does not call onDeleted after unmount', async () => {
    let resolveDelete!: (r: DeleteResult) => void;
    vi.mocked(deleteAccount).mockImplementationOnce(
      () =>
        new Promise<DeleteResult>((r) => {
          resolveDelete = r;
        }),
    );
    const onDeleted = vi.fn();
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(DeleteAccountDialog, {
          user: { id: 'firebase:u1', name: 'Ada', email: 'ada@example.com', provider: 'google' },
          sync: {} as SyncHandle,
          medicationCount: 1,
          doseLogCount: 0,
          onExport: () => {},
          onDeleted,
          onClose: () => {},
        }),
      ),
    );

    const input = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT')[0]!;
    await act(async () => {
      reactProps(input).onChange({ target: { value: 'DELETE' } });
    });
    const form = walkEls(fakeDoc.body, (el) => el.tagName === 'FORM')[0]!;
    await act(async () => {
      void reactProps(form).onSubmit({ preventDefault() {} });
    });
    expect(deleteAccount).toHaveBeenCalledTimes(1);
    expect(fakeDoc.body.textContent).toContain('Confirm with Google in the pop-up…');

    await act(async () => root!.unmount());
    root = null;

    await act(async () => {
      resolveDelete({ deleted: true });
    });
    expect(onDeleted).not.toHaveBeenCalled();
  });
});

describe('dialogs loaded on demand', () => {
  const Hello = ({ name }: { name: string; onClose?: () => void }) => React.createElement('p', null, `Hello ${name}`);
  const render = async (el: React.ReactElement) => {
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () => root!.render(el));
  };

  it('shows a dialog whose code is already loaded in the same render, with no loading step', async () => {
    const [Dialog, preload] = onDemand(async () => Hello);
    await preload();
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    // flushSync: rendered without waiting for anything to resolve.
    act(() => flushSync(() => root!.render(React.createElement(Dialog, { name: 'Ana' }))));
    expect(fakeDoc.body.textContent).toContain('Hello Ana');
  });

  it('loads a dialog not loaded yet when it opens, and loads its code only once', async () => {
    const load = vi.fn(async () => Hello);
    const [Dialog, preload] = onDemand(load);
    await render(React.createElement(Dialog, { name: 'Ben' }));
    expect(fakeDoc.body.textContent).toContain('Hello Ben');
    await preload();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("says when a dialog can't load, and loads it on Try again", async () => {
    let fail = true;
    const load = vi.fn(async () => {
      if (fail) throw new Error('offline');
      return Hello;
    });
    const [Dialog, preload] = onDemand(load);
    await expect(preload()).rejects.toThrow('offline');
    const onClose = vi.fn();
    await render(React.createElement(Dialog, { name: 'Cy', onClose }));
    expect(fakeDoc.body.textContent).toContain("Dosely couldn't load this");
    await act(async () => buttons('Close')[0]!.click());
    expect(onClose).toHaveBeenCalledTimes(1);

    fail = false;
    await act(async () => buttons('Try again')[0]!.click());
    expect(fakeDoc.body.textContent).toContain('Hello Cy');
    expect(fakeDoc.body.textContent).not.toContain("couldn't load");
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('keeps the unlock form a place in the page while it loads, and if it fails', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const [Inline] = onDemand(async () => {
      await gate;
      throw new Error('offline');
    }, loadingPane);
    await render(React.createElement(Inline, { inline: true } as { inline?: boolean }));
    expect(walkEls(fakeDoc.body, (el) => el.getAttribute('aria-label') === 'Loading')).toHaveLength(1);
    await act(async () => release());
    expect(fakeDoc.body.textContent).toContain("Couldn't load");
    expect(buttons('Try again')).toHaveLength(1);
    expect(buttons('Close')).toHaveLength(0);
  });
});

describe('Enter in the medication name field', () => {
  it.each(['nurt', 'lisinopril', 'custom'])('keeps the form open for %s', async (value) => {
    vi.useFakeTimers();
    const matches = value === 'nurt' ? [{ name: 'NURTEC', strengths: [] }]
      : value === 'custom' ? []
      : ['Oral Pill', 'Oral Liquid'].map((route) => ({ name: 'Lisinopril', route, strengths: [] }));
    const search = vi.spyOn(lookup, 'searchDrugs').mockResolvedValue(matches);
    const spell = vi.spyOn(lookup, 'suggestSpellings').mockResolvedValue([]);
    try {
      const onChange = vi.fn();
      const onPick = vi.fn();
      root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
      await act(async () => root!.render(<MedicationNameInput {...{ value, onChange, onPick }} />));
      const input = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT')[0]!;
      input.focus();
      const enter = async () => {
        const preventDefault = vi.fn();
        await act(async () => reactProps(input).onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault }));
        expect(preventDefault).toHaveBeenCalled();
      };
      await act(async () => reactProps(input).onChange({ target: { value } }));
      await enter();
      expect(onPick).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      await enter();
      if (value === 'lisinopril') {
        expect(onPick).not.toHaveBeenCalled();
        expect(input.getAttribute('aria-activedescendant')).toContain('opt-0');
        await enter();
      }
      expect(onPick).toHaveBeenCalledTimes(matches.length ? 1 : 0);
      expect(onChange).toHaveBeenLastCalledWith(matches[0]?.name ?? value);
    } finally {
      search.mockRestore();
      spell.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('Phase 1 UI bug regressions', () => {
  it('D02-B1: typing the passphrase while the backup file is reading does not drop the file', async () => {
    let resolveRead!: (v: unknown) => void;
    vaultCtl.nextRead = new Promise((r) => (resolveRead = r));
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(ExportImportDialog, {
          data: { version: 1, medications: [], doseLogs: [] },
          onImport: () => {},
          onClose: () => {},
        }),
      ),
    );
    await act(async () => walkEls(fakeDoc.body, (el) => el.getAttribute('role') === 'tab' && el.textContent.trim() === 'Import')[0]!.click());
    const fileInput = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT' && el.id.endsWith('imp-file'))[0]!;
    const passInput = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT' && el.id.endsWith('imp-pass'))[0]!;
    await act(async () => {
      reactProps(fileInput).onChange({ target: { files: [{ name: 'backup.medvault' }], value: 'x' } });
      reactProps(passInput).onChange({ target: { value: 'my-passphrase' } });
    });
    await act(async () => resolveRead({ file: 'backup.medvault' }));
    expect(fakeDoc.body.textContent).toContain('backup.medvault');
    const decryptBtn = buttons('Decrypt and preview')[0]!;
    expect(decryptBtn.hasAttribute('disabled')).toBe(false);
  });

  it('D03-B1: dismissing the notification prompt (default) does not report notifications enabled', async () => {
    pushCtl.state = 'default';
    pushCtl.enableResult = 'default';
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(NotificationSettings, {
          enabledMedCount: 1,
          lastSync: null,
          onStateChange: () => {},
          onClose: () => {},
        }),
      ),
    );
    await act(async () => buttons('Turn on notifications')[0]!.click());
    expect(fakeDoc.body.textContent).not.toContain('Notifications enabled');
    expect(fakeDoc.body.textContent).toContain('Notifications are off on this device.');
  });

  it('D03-B2: editing and restoring the original medication name keeps saved drugInfo on save', async () => {
    const drugInfo = {
      genericName: 'Lisinopril',
      brandNames: ['Zestril'],
      drugClasses: ['ACE Inhibitor'],
      sources: [],
      purpose: 'Lowers blood pressure',
      fetchedAt: '2026-01-01T00:00:00.000Z',
    };
    const initial = {
      id: 'm1',
      name: 'Lisinopril',
      dosage: '10 mg',
      form: 'Tablet',
      quantityPerDose: 1,
      color: '#2563eb',
      schedule: { preset: 'daily' as const, useSpecificTimes: true, times: ['08:00'], startDate: '2026-01-01' },
      notificationsEnabled: true,
      drugInfo,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const onSave = vi.fn();
    root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
    await act(async () =>
      root!.render(
        React.createElement(MedForm, {
          initial,
          logs: [],
          existingCount: 1,
          onSave,
          onClose: () => {},
        }),
      ),
    );
    const nameInput = walkEls(fakeDoc.body, (el) => el.tagName === 'INPUT' && el.getAttribute('role') === 'combobox')[0]!;
    await act(async () => {
      reactProps(nameInput).onChange({ target: { value: 'Lisinopri' } });
    });
    await act(async () => {
      reactProps(nameInput).onChange({ target: { value: 'Lisinopril' } });
    });
    const form = walkEls(fakeDoc.body, (el) => el.tagName === 'FORM')[0]!;
    await act(async () => {
      reactProps(form).onSubmit({ preventDefault() {} });
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].drugInfo).toEqual(drugInfo);
  });
});
