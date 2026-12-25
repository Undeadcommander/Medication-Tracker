import { useEffect, useState } from 'react';
import {
  disablePush,
  enablePush,
  getPlatformInfo,
  getPushState,
  PUSH_SERVER_CONFIGURED,
  sendTestNotification,
  type PushState,
} from '../lib/push';
import { Alert, Icon } from './Icon';
import { Pane } from './Pane';

interface Props {
  enabledMedCount: number;
  lastSync: { count: number; mode: 'push' | 'local' | 'off' } | null;
  onStateChange: () => void;
  onClose: () => void;
}

const STATE_TEXT: Record<PushState, string> = {
  unsupported: "This browser doesn't support notifications.",
  'ios-needs-install': 'On iPhone and iPad, add Dosely to your Home Screen to get notifications.',
  denied: 'Notifications are blocked for this site. Allow them in your browser or system settings, then reload.',
  default: 'Notifications are off on this device.',
  granted: "Notifications are allowed, but the reminder server isn't reachable. Reminders only arrive while Dosely is open.",
  subscribed: 'Notifications are on. Reminders arrive even when Dosely is closed.',
};

export function NotificationSettings({ enabledMedCount, lastSync, onStateChange, onClose }: Props) {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const platform = getPlatformInfo();

  useEffect(() => {
    getPushState().then(setState);
  }, []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
    } catch (e) {
      setMessage({ kind: 'error', text: e instanceof Error ? e.message : 'Something went wrong' });
    } finally {
      setBusy(false);
      setState(await getPushState());
      onStateChange();
    }
  };

  const enable = () =>
    run(async () => {
      const s = await enablePush();
      if (s === 'denied') throw new Error('Permission was denied.');
      if (s === 'subscribed') setMessage({ kind: 'success', text: 'Push notifications enabled.' });
      else if (s === 'granted') setMessage({ kind: 'success', text: 'Notifications enabled (local mode).' });
    });

  const disable = () =>
    run(async () => {
      await disablePush();
      setMessage({ kind: 'success', text: 'Push notifications turned off for this device.' });
    });

  const test = () =>
    run(async () => {
      await sendTestNotification();
      setMessage({ kind: 'success', text: 'Test notification sent. It should appear in a few seconds.' });
    });

  const on = state === 'subscribed' || state === 'granted';

  return (
    <Pane title="Notifications" onClose={onClose}>
      <div className="notif">
        <div className={`notif-status ${on ? 'on' : ''}`} role="status">
          <span className="notif-symbol"><Icon name={on ? 'bell' : 'belloff'} size={24} /></span>
          <span>
            {!state
              ? 'Checking…'
              : state === 'granted' && !PUSH_SERVER_CONFIGURED
                ? 'Notifications are on. This site has no reminder server, so reminders only appear while Dosely is open on screen. iPhone pauses it when you switch away. If you reopen it within 2 hours of a missed dose, you get that reminder then.'
                : STATE_TEXT[state]}
          </span>
        </div>

        {state === 'ios-needs-install' && (
          <ol className="ios-steps">
            <li>
              Open this page in <strong>Safari</strong>.
            </li>
            <li>
              Tap the <strong>Share</strong> button <Icon name="share" size={18} />.
            </li>
            <li>
              Choose <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.
            </li>
            <li>Open Dosely from your Home Screen and come back here to turn on notifications.</li>
            <li className="muted">This needs iOS / iPadOS 16.4 or later.</li>
          </ol>
        )}

        <div className="notif-actions">
          {(state === 'default' || (state === 'granted' && PUSH_SERVER_CONFIGURED)) && (
            <button type="button" className="btn btn-primary btn-lg" onClick={enable} disabled={busy}>
              {state === 'granted' ? 'Retry push setup' : 'Turn on notifications'}
            </button>
          )}
          {on && (
            <button type="button" className="btn" onClick={test} disabled={busy}>
              Send a test notification
            </button>
          )}
          {state === 'subscribed' && (
            <button type="button" className="btn btn-ghost" onClick={disable} disabled={busy}>
              Turn off on this device
            </button>
          )}
        </div>

        {message && <Alert kind={message.kind} role="status">{message.text}</Alert>}

        <p className="field-hint">Reminders never show medication names.</p>
        <p className="field-hint">
          {enabledMedCount} medication{enabledMedCount === 1 ? '' : 's'} with reminders on.
          {lastSync && lastSync.mode !== 'off' && ` ${lastSync.count} upcoming reminders scheduled (${lastSync.mode === 'push' ? 'push' : 'while open'}).`}
        </p>
        {!platform.isIOS && (
          <p className="field-hint">
            If reminders don't appear, check your device's Focus or Do Not Disturb mode.
          </p>
        )}
      </div>
    </Pane>
  );
}
