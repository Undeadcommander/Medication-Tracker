import { describe, expect, it } from 'vitest';
import { thumbFor } from './scrollbar';

describe('thumbFor', () => {
  it('needs no bar when the page fits', () => {
    expect(thumbFor(700, 800, 800, 0)).toBeNull();
  });
  it('goes from one end of the track to the other, and no further', () => {
    expect(thumbFor(700, 800, 1600, 0)).toEqual({ size: 350, at: 0 });
    expect(thumbFor(700, 800, 1600, 400)).toEqual({ size: 350, at: 175 });
    expect(thumbFor(700, 800, 1600, 800)).toEqual({ size: 350, at: 350 });
    expect(thumbFor(700, 800, 1600, 900)?.at).toBe(350);
    expect(thumbFor(700, 800, 1600, -50)?.at).toBe(0);
  });
  it('stays big enough to grab on a very long page', () => {
    expect(thumbFor(700, 800, 80_000, 79_200)).toEqual({ size: 40, at: 660 });
  });
});
