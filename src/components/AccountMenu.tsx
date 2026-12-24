import { useEffect, useRef, useState } from 'react';
import { initials, type User } from '../lib/auth';
import { clearCachedAvatar, evictAvatarSwEntry, readCachedAvatar, warmCachedAvatar } from '../lib/avatarCache';
import type { SyncStatus } from '../lib/sync';
import { animatesOut } from '../lib/leave';
import { Alert, Icon } from './Icon';

interface Props {
  user: User;
  syncStatus?: SyncStatus | null;
  /** Left out while the account is locked (nothing of its data is available then). */
  onNotifications?: () => void;
  onExportImport?: () => void;
  /** Cloud encryption settings (signed-in accounts only). */
  onEncryption?: () => void;
  onSignOut: () => void;
  onDeleteAccount: () => void;
}

export function Avatar({ user, size = 36 }: { user: User; size?: number }) {
  const avatarKey = `${user.id}\0${user.picture ?? ''}`;
  const [prevKey, setPrevKey] = useState(avatarKey);
  const [cachedSrc, setCachedSrc] = useState<string | null>(() => readCachedAvatar(user.id, user.picture));
  const [loaded, setLoaded] = useState(() => Boolean(cachedSrc));
  const [broken, setBroken] = useState(false);
  const keyRef = useRef(avatarKey);
  const imgRef = useRef<HTMLImageElement>(null);
  keyRef.current = avatarKey;

  // Adjust synchronously during render when user/picture changes (avoids both a mount-time reset
  // that flickers memory-cached images and a 1-frame stale avatar on picture change).
  if (prevKey !== avatarKey) {
    const hit = readCachedAvatar(user.id, user.picture);
    setPrevKey(avatarKey);
    setCachedSrc(hit);
    setLoaded(Boolean(hit));
    setBroken(false);
  }

  // If a remote <img> was already synchronously complete from memory cache, mark it loaded right away.
  useEffect(() => {
    if (cachedSrc || loaded || broken || !user.picture) return;
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      setLoaded(true);
      void warmCachedAvatar(user.id, user.picture);
    }
  }, [cachedSrc, loaded, broken, user.id, user.picture]);

  const fallback = (
    <span className="avatar avatar-fallback" style={{ width: size, height: size, fontSize: size * 0.4 }} aria-hidden>
      {user.provider === 'guest' ? <Icon name="user" size={22} /> : initials(user.name)}
    </span>
  );

  if (user.picture && !broken) {
    if (cachedSrc) {
      return (
        <img
          className="avatar"
          src={cachedSrc}
          alt=""
          width={size}
          height={size}
          decoding="sync"
          onError={() => {
            clearCachedAvatar();
            setCachedSrc(null);
            setLoaded(false);
          }}
        />
      );
    }
    // Uncached remote photo: show initials immediately underneath instead of a blank grey circle,
    // and cache a compact local data: URL once loaded so future launches paint in 0 ms.
    const url = user.picture;
    const uid = user.id;
    const expectedKey = avatarKey;
    return (
      <span className="avatar-wrap" style={{ width: size, height: size }}>
        {!loaded && fallback}
        <img
          ref={imgRef}
          className={`avatar avatar-remote${loaded ? ' loaded' : ''}`}
          src={url}
          alt=""
          width={size}
          height={size}
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => {
            if (keyRef.current !== expectedKey) return;
            setLoaded(true);
            void warmCachedAvatar(uid, url);
          }}
          onError={() => {
            evictAvatarSwEntry(url);
            if (keyRef.current === expectedKey) setBroken(true);
          }}
        />
      </span>
    );
  }
  return fallback;
}

const SYNC_TEXT: Record<SyncStatus['state'], string> = {
  connecting: 'Connecting to cloud sync…',
  synced: 'Synced across your devices',
  saving: 'Saving to the cloud…',
  offline: 'Offline. Changes will sync when you reconnect.',
  error: 'Cloud sync problem',
  locked: 'Locked. Unlock this device to sync.',
  setup: 'Set up encrypted sync to back up your data',
};

export function AccountMenu({ user, syncStatus, onNotifications, onExportImport, onEncryption, onSignOut, onDeleteAccount }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      ref.current?.querySelector<HTMLElement>('.account-button')?.focus();
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('focusin', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('focusin', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const choose = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  return (
    <div className="account" ref={ref}>
      <button
        type="button"
        className="account-button"
        aria-expanded={open}
        aria-label={`Account: ${user.name}`}
        onClick={() => setOpen((o) => !o)}
      >
        <Avatar user={user} size={44} />
      </button>
      {open && (
        <div ref={animatesOut} className="account-menu card">
          <div className="account-identity">
            <div className="account-name">{user.name}</div>
            <div className="muted account-email">
              {user.provider === 'guest' ? 'Not signed in' : user.email ?? 'Google account'}
            </div>
            {syncStatus ? (
              <div className={`account-sync sync-${syncStatus.state}`} role="status" title={syncStatus.message}>
                {syncStatus.lock === 'unlocked' && (
                  <>
                    <Icon name="lock" size={16} />
                    <span className="visually-hidden">End-to-end encrypted. </span>
                  </>
                )}
                {syncStatus.state === 'error' && syncStatus.message ? syncStatus.message : SYNC_TEXT[syncStatus.state]}
              </div>
            ) : (
              user.provider === 'guest' && <div className="account-sync">Sign in with Google to sync across devices</div>
            )}
          </div>
          {syncStatus?.warning && <Alert kind="warning" role="status">{syncStatus.warning}</Alert>}
          <div className="account-menu-list">
            {onNotifications && (
              <button type="button" className="account-item" onClick={choose(onNotifications)}>
                <Icon name="bell" /> Notification settings
              </button>
            )}
            {onEncryption && (
              <button type="button" className="account-item" onClick={choose(onEncryption)}>
                <Icon name="lock" />
                {syncStatus?.lock === 'locked' ? 'Unlock cloud sync' : syncStatus?.lock === 'needs-setup' ? 'Set up encrypted sync' : 'Cloud encryption'}
              </button>
            )}
            {onExportImport && (
              <button type="button" className="account-item" onClick={choose(onExportImport)}>
                <Icon name="download" /> Export / import data
              </button>
            )}
            <button type="button" className="account-item" onClick={choose(onSignOut)}>
              <Icon name="out" /> {user.provider === 'guest' ? 'Sign in with Google' : 'Sign out'}
            </button>
            <button type="button" className="account-item account-item-danger" onClick={choose(onDeleteAccount)}>
              <Icon name="trash" /> {user.provider === 'guest' ? 'Delete all data' : 'Delete account'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
