import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MigrationBanner, migrationTarget } from './MigrationBanner';

describe('migrationTarget', () => {
  it('is the new https site, and nothing when unset, invalid, insecure or already there', () => {
    expect(migrationTarget('https://new.example/', 'https://old.example/app/')?.host).toBe('new.example');
    expect(migrationTarget(undefined, 'https://old.example/')).toBeNull();
    expect(migrationTarget('', 'https://old.example/')).toBeNull();
    expect(migrationTarget('not a url', 'https://old.example/')).toBeNull();
    expect(migrationTarget('http://new.example/', 'https://old.example/')).toBeNull();
    expect(migrationTarget('https://new.example/', 'https://new.example/?take=1')).toBeNull();
  });
});

describe('MigrationBanner', () => {
  it('names the new address, links to it safely, and can be dismissed', () => {
    const html = renderToStaticMarkup(<MigrationBanner target={new URL('https://new.example/')} onDismiss={() => {}} />);
    expect(html).toContain('Dosely is moving to new.example.');
    expect(html).toMatch(/<a [^>]*href="https:\/\/new\.example\/"[^>]*rel="noopener noreferrer"/);
    expect(html).toContain('aria-label="Dismiss"');
    // The steps start collapsed.
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('<ol');
  });
});
