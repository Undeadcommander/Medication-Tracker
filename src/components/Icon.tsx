import type { ReactNode } from 'react';

/** Line icons, drawn on a 24 x 24 grid. */
const PATHS = {
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  x: 'M6 6l12 12M18 6L6 18',
  back: 'M14.5 5.5L8 12l6.5 6.5',
  next: 'M9.5 5.5L16 12l-6.5 6.5',
  down: 'M5.5 9.5L12 16l6.5-6.5',
  user: 'M8 8a4 4 0 108 0 4 4 0 10-8 0M4.5 20c1.2-3.8 4-5.5 7.5-5.5s6.3 1.7 7.5 5.5',
  bell: 'M6 16.5V11a6 6 0 0112 0v5.5l1.5 2h-15zM10 21h4',
  belloff: 'M8 6.5A6 6 0 0118 11v4.5M6 10.5v6l-1.5 2H17M10 21h4M4 4l16 16',
  lock: 'M7.5 11h9a2.5 2.5 0 012.5 2.5V18a2.5 2.5 0 01-2.5 2.5h-9A2.5 2.5 0 015 18v-4.5A2.5 2.5 0 017.5 11zM8 11V8a4 4 0 018 0v3',
  download: 'M12 4v11M7.5 10.5L12 15l4.5-4.5M5 20h14',
  doc: 'M7 3.5h7L18.5 8v12.5H7zM14 3.5V8h4.5',
  share: 'M12 15V4M8 7.5l4-4 4 4M6.5 11H5v9.5h14V11h-1.5',
  out: 'M14 4.5H7A1.5 1.5 0 005.5 6v12A1.5 1.5 0 007 19.5h7M10.5 12H20M16.5 8.5L20 12l-3.5 3.5',
  trash: 'M5 7h14M10 4h4M7 7l1 13h8l1-13M10.5 11v5.5M13.5 11v5.5',
  edit: 'M5 19l1-4L16.5 4.5l3 3L9 18z',
  warn: 'M12 4L2.8 19.5h18.4zM12 10v4.5M12 17v.3',
  list: 'M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.2M4.5 12h.2M4.5 17.5h.2',
  clock: 'M4 12a8 8 0 1016 0 8 8 0 10-16 0M12 7.5V12l3 2',
  calendar: 'M6.5 5.5h11A2.5 2.5 0 0120 8v9.5a2.5 2.5 0 01-2.5 2.5h-11A2.5 2.5 0 014 17.5V8a2.5 2.5 0 012.5-2.5zM4 10h16M8.5 3.5v4M15.5 3.5v4',
  offline: 'M4 4l16 16M8.5 8.2A6 6 0 0118 11a4 4 0 012.3 7M16 19H7.5a4.5 4.5 0 01-.7-8.9',
} as const;

export type IconName = keyof typeof PATHS;

/** Decorative: the text or label beside it says what it means. */
export function Icon({ name, size = 20, weight = 2 }: { name: IconName; size?: number; weight?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={weight} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PATHS[name]} />
    </svg>
  );
}

const ALERT_ICON = { error: 'warn', warning: 'warn', success: 'check', info: 'clock' } as const;

/** A message box. `actions` are its buttons, under the text (beside it on wide screens when `wide`). */
export function Alert({
  kind,
  icon,
  role,
  actions,
  wide = false,
  children,
}: {
  kind: keyof typeof ALERT_ICON;
  icon?: IconName;
  role?: 'alert' | 'status' | 'note';
  actions?: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`alert alert-${kind}${wide ? ' alert-wide' : ''}`} role={role}>
      <Icon name={icon ?? ALERT_ICON[kind]} />
      <div className="alert-body">
        {children}
        {actions && !wide && <div className="alert-actions">{actions}</div>}
      </div>
      {actions && wide && <div className="alert-actions">{actions}</div>}
    </div>
  );
}
