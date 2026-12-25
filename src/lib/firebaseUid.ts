import type { User } from './auth';

/** The Firebase uid for a Google account, or undefined for guests. */
export function firebaseUid(user: Pick<User, 'id' | 'provider'>): string | undefined {
  return user.provider === 'google' && user.id.startsWith('firebase:') ? user.id.slice('firebase:'.length) : undefined;
}
