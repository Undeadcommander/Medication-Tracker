import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// Agents load these files in every session, so every line costs tokens each time.
const FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
const MAX_TOKENS = 1500; // estimated as characters / 4

// Deploy builds run the tests too, and a long guide must never block a deploy. (Not `CI`: agent shells may set it.)
const deploying = Boolean(process.env.CF_PAGES || process.env.WORKERS_CI || process.env.GITHUB_ACTIONS);

const read = (file: string) => {
  const url = new URL(`../${file}`, import.meta.url);
  // AGENTS.md must exist: if this test moves and the path goes stale, fail instead of measuring nothing.
  return file === 'AGENTS.md' || existsSync(url) ? readFileSync(url, 'utf8').replace(/\r\n/g, '\n') : '';
};

it.skipIf(deploying)('keeps the agent guide short enough to load in every session', () => {
  const text = FILES.map(read).join('\n');
  const tokens = Math.ceil(text.length / 4);
  expect(
    tokens,
    `${FILES.join(' + ')} are about ${tokens} tokens; the limit is ${MAX_TOKENS}. Move details to docs/ and leave a one-line ` +
      'pointer saying when to read them. Never cut a safety rule to fit, and raise the limit only if the user agrees.',
  ).toBeLessThanOrEqual(MAX_TOKENS);
  expect(text, 'Point to docs with a normal link: an @ import loads the whole file in every session.').not.toMatch(
    /(?:^|\s)@(?!(?:\.\/)?AGENTS\.md\b)(?:\[[^\]]*\]\()?[\w.\/\\:~-]+\.md\b/,
  );
});
