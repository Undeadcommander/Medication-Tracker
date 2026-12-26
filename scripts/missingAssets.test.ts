import { describe, expect, it } from 'vitest';
import { missingAssets } from './missingAssets';

describe('files the scripts preload', () => {
  const code = 'const d=["assets/sync-a_1.js","assets/index-B2.css"];import(`./sync-a_1.js`)';
  const sync = { type: 'chunk' as const, code: '' };

  it('finds one the build does not have, such as the inlined startup stylesheet', () => {
    expect(missingAssets({ 'assets/SignIn.js': { type: 'chunk', code }, 'assets/sync-a_1.js': sync })).toEqual([
      'assets/SignIn.js -> assets/index-B2.css',
    ]);
  });

  it('accepts a build that has them all', () => {
    expect(
      missingAssets({ 'assets/SignIn.js': { type: 'chunk', code }, 'assets/sync-a_1.js': sync, 'assets/index-B2.css': { type: 'asset' } }),
    ).toEqual([]);
  });
});
