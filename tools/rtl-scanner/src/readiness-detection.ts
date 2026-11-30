import { chromium, type Browser } from '@playwright/test';
import { isLoopbackHttpUrl } from './locale-detection.js';

// A1 (v0.8.0): probe-verified readiness detection. A ready selector is accepted only when a real page load shows it
// matching a visible element with a non-zero size and real content, in every URL checked. No selector is assumed.
// Candidates are tried in a fixed order and none is trusted until verified.

/** Candidate root selectors, tried in order. Each must be verified by a probe before use. */
export const READINESS_CANDIDATES = ['#root > *', '#app > *', '#__next > *', 'main', '[role="main"]'] as const;

export interface CandidateObservation {
  selector: string;
  matches: number;
  /** At least one match is visible with a non-zero box. */
  visible: boolean;
  /** At least one visible match has text or a meaningful descendant (img, svg, canvas, input, video). */
  hasContent: boolean;
}

export interface ReadinessLoad {
  url: string;
  ok: boolean;
  reason?: string;
  observations?: CandidateObservation[];
}

/** Loads one URL in an isolated context and observes every candidate. Must never throw; failures are data. */
export type ReadinessProber = (url: string, candidates: readonly string[], signal: AbortSignal) => Promise<ReadinessLoad>;

export type ReadinessResult =
  | { status: 'verified'; selector: string; reason: string; loads: ReadinessLoad[] }
  | { status: 'not-verified'; reason: string; loads: ReadinessLoad[] };

/** A candidate passes one load when it matches, is visible with size, and has real content. */
export function candidatePasses(observation: CandidateObservation | undefined): boolean {
  return !!observation && observation.matches > 0 && observation.visible && observation.hasContent;
}

/**
 * Verifies one ready selector across every URL. The first candidate (in fixed order) that passes in every load wins.
 * The page must be loopback and the probe count is bounded by the number of URLs.
 */
export async function detectReadiness(input: {
  urls: readonly string[];
  prober: ReadinessProber;
  candidates?: readonly string[];
  signal?: AbortSignal;
}): Promise<ReadinessResult> {
  const candidates = input.candidates ?? READINESS_CANDIDATES;
  const signal = input.signal ?? new AbortController().signal;
  if (input.urls.length === 0) return { status: 'not-verified', reason: 'No page was given to check.', loads: [] };
  if (!input.urls.every(url => isLoopbackHttpUrl(url))) return { status: 'not-verified', reason: 'The readiness check only runs on loopback addresses.', loads: [] };
  const loads: ReadinessLoad[] = [];
  for (const url of input.urls) {
    if (signal.aborted) return { status: 'not-verified', reason: 'The readiness check was stopped before it finished.', loads };
    let load: ReadinessLoad;
    try { load = await input.prober(url, candidates, signal); } catch (error) { load = { url, ok: false, reason: error instanceof Error ? error.message : 'PROBE_FAILED' }; }
    loads.push(load);
    if (!load.ok) return { status: 'not-verified', reason: `The page could not be checked (${load.reason ?? 'unknown'}).`, loads };
  }
  for (const selector of candidates) {
    const everyLoad = loads.every(load => candidatePasses(load.observations?.find(o => o.selector === selector)));
    if (everyLoad) return { status: 'verified', selector, reason: `"${selector}" matches visible content in every checked page.`, loads };
  }
  return {
    status: 'not-verified',
    reason: 'No candidate root shows visible content on the page. Enter a ready selector in Advanced Options.',
    loads,
  };
}

// ---- Chromium readiness prober -------------------------------------------------------------------------------------

export interface BrowserReadinessProber {
  prober: ReadinessProber;
  close(): Promise<void>;
}

/** One browser; a fresh context per load; non-loopback requests aborted; contexts closed in finally. */
export async function createBrowserReadinessProber(options: { timeoutMs?: number; launch?: () => Promise<Browser> } = {}): Promise<BrowserReadinessProber> {
  const browser = await (options.launch ?? (() => chromium.launch({ headless: true })))();
  const timeout = options.timeoutMs ?? 10_000;
  const prober: ReadinessProber = async (url, candidates, signal) => {
    if (signal.aborted) return { url, ok: false, reason: 'DETECTION_TIMEOUT' };
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    try {
      await context.route('**/*', route => (isLoopbackHttpUrl(route.request().url()) ? route.continue() : route.abort()));
      const page = await context.newPage();
      page.setDefaultTimeout(timeout);
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      if (!response || response.status() >= 400) return { url, ok: false, reason: `HTTP_${response?.status() ?? 'NO_RESPONSE'}` };
      // Give client-rendered applications time to mount any candidate before observing.
      await page.waitForFunction((list: string[]) => list.some(sel => document.querySelector(sel)), candidates as string[], { timeout: 5000 }).catch(() => undefined);
      const observations = await page.evaluate((list: string[]) => list.map(selector => {
        const nodes = [...document.querySelectorAll(selector)];
        const visibleNodes = nodes.filter(node => {
          const box = (node as HTMLElement).getBoundingClientRect();
          const style = getComputedStyle(node as HTMLElement);
          return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        });
        const hasContent = visibleNodes.some(node => (node.textContent || '').trim().length > 0 || !!node.querySelector('img,svg,canvas,input,video,textarea,select'));
        return { selector, matches: nodes.length, visible: visibleNodes.length > 0, hasContent };
      }), candidates as string[]);
      return { url, ok: true, observations };
    } catch (error) {
      const name = error instanceof Error ? error.name : 'PROBE_FAILED';
      return { url, ok: false, reason: name === 'TimeoutError' ? 'PROBE_TIMEOUT' : 'PROBE_FAILED' };
    } finally {
      await context.close().catch(() => undefined);
    }
  };
  return { prober, close: () => browser.close().catch(() => undefined) };
}
