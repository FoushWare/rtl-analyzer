import { describe, expect, it } from 'vitest';
import type { Prober, ProbeResult } from '../src/locale-detection.js';
import { runAutoDetect } from '../src/preview-detection.js';
import { READINESS_CANDIDATES, type ReadinessProber } from '../src/readiness-detection.js';

// A2 (v0.8.0): one Auto Detect run chooses the ready selector first. A typed selector is the manual override. A detected
// selector is used for the direction check. When readiness is not verified, no direction is claimed and no direction
// page is loaded.

const base = 'http://127.0.0.1:4200/';
const readinessFor = (matching: string | undefined): ReadinessProber => async url => ({
  url, ok: true,
  observations: READINESS_CANDIDATES.map(selector => ({ selector, matches: selector === matching ? 1 : 0, visible: selector === matching, hasContent: selector === matching })),
});

/** A direction prober that flips html[dir] between ?lang=en and ?lang=ar, and records the selector it was bound to. */
function directionFactory(seen: string[]) {
  return (readySelector: string): Prober => {
    seen.push(readySelector);
    return async (url: string): Promise<ProbeResult> => {
      const lang = new URL(url).searchParams.get('lang');
      return { ok: true, finalUrl: url, dir: lang === 'ar' ? 'rtl' : 'ltr', readyCount: 1, ready: true };
    };
  };
}

describe('runAutoDetect', () => {
  it('uses a typed Ready Selector as the manual override, without running readiness', async () => {
    const seen: string[] = [];
    const result = await runAutoDetect(
      { baseUrl: base, readySelector: '.brand', declaredParams: {} },
      { directionProberFor: directionFactory(seen), readinessProber: async () => { throw new Error('readiness must not run'); } },
    );
    expect(result.readiness).toMatchObject({ source: 'manual', selector: '.brand' });
    expect(seen).toEqual(['.brand']);
    expect(result.status).toBe('direction-verified');
  });

  it('detects and verifies the ready selector, then checks direction with that selector', async () => {
    const seen: string[] = [];
    const result = await runAutoDetect(
      { baseUrl: base, readySelector: '', declaredParams: {} },
      { directionProberFor: directionFactory(seen), readinessProber: readinessFor('#app > *') },
    );
    expect(result.readiness).toMatchObject({ source: 'detected', selector: '#app > *' });
    expect(seen).toEqual(['#app > *']);
    expect(result.status).toBe('direction-verified');
    expect(result.wording).toBe('Direction verified · Visual review required');
  });

  it('a page whose readiness is not verified is never treated as ready: no direction is checked and nothing is claimed', async () => {
    const seen: string[] = [];
    const result = await runAutoDetect(
      { baseUrl: base, readySelector: '', declaredParams: {} },
      { directionProberFor: directionFactory(seen), readinessProber: readinessFor(undefined) },
    );
    expect(result.status).toBe('manual-required');
    expect(result.readiness.source).toBe('none');
    expect(result.reason).toMatch(/Enter a ready selector/);
    expect(seen).toEqual([]);
    expect(result.wording).toBeUndefined();
  });

  it('the typed selector overrides a detected one: a manual choice is never replaced silently', async () => {
    const seen: string[] = [];
    const result = await runAutoDetect(
      { baseUrl: base, readySelector: '#root > section', declaredParams: {} },
      { directionProberFor: directionFactory(seen), readinessProber: readinessFor('#root > *') },
    );
    expect(result.readiness.source).toBe('manual');
    expect(seen).toEqual(['#root > section']);
  });
});
