import { expect, it } from 'vitest';
import { checkStartupSize, startupFiles, type Bundle } from './startupSize';

const chunk = (code: string, imports: string[] = [], isEntry = false) => ({ type: 'chunk' as const, code, imports, isEntry });
/** Text that gzip can't shrink much. */
const noise = (length: number) => {
  let seed = 1;
  return Array.from({ length }, () => String.fromCharCode(35 + ((seed = (seed * 48271) % 2147483647) % 57))).join('');
};
const bundle = (): Bundle => ({
  'index.html': { type: 'asset', source: '<link rel="stylesheet" crossorigin href="/base/assets/index-1.css">' },
  'assets/index-1.css': { type: 'asset', source: new TextEncoder().encode('.a{}') },
  'assets/index-1.js': chunk('entry', ['assets/vendor-1.js'], true),
  'assets/vendor-1.js': chunk('vendor', ['assets/shared-1.js', 'assets/index-1.js']),
  'assets/shared-1.js': chunk('shared'),
  'assets/later-1.js': chunk(noise(50_000)),
  'assets/later-1.css': { type: 'asset', source: noise(50_000) },
});

it('counts the page, its styles and every statically imported script once, but nothing loaded later', () => {
  expect(startupFiles(bundle()).map((f) => f.file).sort()).toEqual([
    'assets/index-1.css',
    'assets/index-1.js',
    'assets/shared-1.js',
    'assets/vendor-1.js',
    'index.html',
  ]);
});

it('passes under the limit and fails above it, naming the files', () => {
  expect(checkStartupSize(bundle(), 1)).toContain('limit 1 kB');
  const big = bundle();
  big['assets/shared-1.js'] = chunk(noise(20_000));
  expect(() => checkStartupSize(big, 1)).toThrow(/over the 1 kB limit:[\s\S]*assets\/shared-1\.js/);
});

it('fails when the build has no entry script, instead of passing without checking anything', () => {
  expect(() => checkStartupSize({ 'index.html': { type: 'asset', source: '' } }, 100)).toThrow('no entry script');
});
