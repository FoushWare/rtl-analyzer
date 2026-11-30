import { chromium, type Browser } from '@playwright/test';

// M2 (v0.8.0): read-only Auto Detect for direction switching from one base Preview URL.
//
// Safety boundaries (see docs/verification/v0.8.0-implementation-plan-2026-11-28.md, section 4):
// - Loopback http(s) URLs only; every probe stays on the base URL's origin.
// - GET navigations only. No clicks, typing, form submissions or hover actions. Language controls are never used.
// - Each probe runs in a fresh browser context with no shared storage. Non-loopback requests are aborted.
// - A bounded number of probes, and a timeout per probe.
// - A matching html[dir] is necessary but not sufficient. Results say "Direction verified · Visual review required".

export const DIRECTION_WORDING = 'Direction verified · Visual review required';

export type DetectionStatus = 'detected' | 'direction-verified' | 'manual-required' | 'unsupported';

export type DirectionMechanism =
  | { kind: 'query'; parameter: 'lang' | 'locale' | 'dir'; ltrValue: string; rtlValue: string }
  | { kind: 'path'; ltrSegment: 'en'; rtlSegment: 'ar' };

export interface ProbeSuccess {
  ok: true;
  /** Final URL after any redirect. */
  finalUrl: string;
  dir: string | null;
  /** Number of elements matching the ready selector (visible or not). */
  readyCount: number;
  /** Whether the ready selector matched a visible element. */
  ready: boolean;
}
export interface ProbeFailure { ok: false; reason: string }
export type ProbeResult = ProbeSuccess | ProbeFailure;

/** Loads one URL in an isolated context. Must never throw; failures are returned as data. */
export type Prober = (url: string, signal: AbortSignal) => Promise<ProbeResult>;

export interface ProbeRecord { url: string; ok: boolean; dir?: string | null; ready?: boolean; reason?: string }

export interface DetectionResult {
  status: DetectionStatus;
  /** Human-readable explanation, safe to display. */
  reason: string;
  mechanism?: DirectionMechanism;
  /** Declared parameters appended to every probed URL. */
  declaredParams: Record<string, string>;
  ltrUrl?: string;
  rtlUrl?: string;
  /** Set only when status is direction-verified. */
  wording?: typeof DIRECTION_WORDING;
  probes: ProbeRecord[];
}

export interface DetectionInput {
  baseUrl: string;
  readySelector: string;
  /** Parameters the user declared in Advanced settings. Never guessed. */
  declaredParams?: Record<string, string>;
  /** `unsupported` when discovery says the framework cannot be previewed live. */
  framework?: 'supported' | 'unsupported';
  prober: Prober;
  /** Hard cap on page loads, including the baseline. Default 10. */
  maxProbes?: number;
  /** Overall deadline for the whole detection. Default 60 s. */
  timeoutMs?: number;
}

export const MAX_PROBES_DEFAULT = 10;
export const TOTAL_TIMEOUT_DEFAULT = 60_000;
const PARAM_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const PARAM_VALUE = /^[^\u0000-\u001f\u007f]{0,64}$/;

/** Loopback hosts only. Mirrors the dashboard's own origin rule. */
export function isLoopbackHttpUrl(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

function validDeclaredParams(params: Record<string, string>): string | undefined {
  for (const [key, value] of Object.entries(params)) {
    if (!PARAM_NAME.test(key)) return `Declared parameter name "${key}" is not allowed.`;
    if (!PARAM_VALUE.test(value)) return `Declared parameter "${key}" has an invalid value.`;
  }
  return undefined;
}

function withParams(base: URL, params: Record<string, string>): URL {
  const url = new URL(base.href);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

/** Candidate URLs for one mechanism and one mode. Declared parameters are always appended. */
function urlFor(base: URL, mechanism: DirectionMechanism, mode: 'ltr' | 'rtl', declared: Record<string, string>): string {
  if (mechanism.kind === 'query') {
    const url = withParams(base, declared);
    url.searchParams.set(mechanism.parameter, mode === 'ltr' ? mechanism.ltrValue : mechanism.rtlValue);
    return url.href;
  }
  const url = withParams(base, declared);
  const segments = url.pathname.split('/');
  const index = segments.findIndex(segment => segment === 'en' || segment === 'ar');
  if (index < 0) throw new Error('PATH_MECHANISM_WITHOUT_LOCALE_SEGMENT');
  segments[index] = mode === 'ltr' ? mechanism.ltrSegment : mechanism.rtlSegment;
  url.pathname = segments.join('/');
  return url.href;
}

/** Mechanisms to try, in fixed order. Only mechanisms that apply to the base URL are included. */
export function candidateMechanisms(base: URL): DirectionMechanism[] {
  const list: DirectionMechanism[] = [
    { kind: 'query', parameter: 'lang', ltrValue: 'en', rtlValue: 'ar' },
    { kind: 'query', parameter: 'locale', ltrValue: 'en', rtlValue: 'ar' },
    { kind: 'query', parameter: 'dir', ltrValue: 'ltr', rtlValue: 'rtl' },
  ];
  const segments = base.pathname.split('/');
  if (segments.some(segment => segment === 'en' || segment === 'ar')) list.push({ kind: 'path', ltrSegment: 'en', rtlSegment: 'ar' });
  return list;
}

function samePath(a: string, b: string): boolean {
  return new URL(a).pathname === new URL(b).pathname;
}

/**
 * Read-only direction detection. The prober is injected so the algorithm can be tested without a browser.
 * Returns a result for every input; it does not throw for probe failures.
 */
export async function detectDirection(input: DetectionInput): Promise<DetectionResult> {
  const declaredParams = input.declaredParams ?? {};
  const probes: ProbeRecord[] = [];
  const base = (() => { try { return new URL(input.baseUrl); } catch { return undefined; } })();
  const finish = (status: DetectionStatus, reason: string, extra: Partial<DetectionResult> = {}): DetectionResult => ({
    status, reason, declaredParams, probes, ...extra,
    ...(status === 'direction-verified' ? { wording: DIRECTION_WORDING } : {}),
  });

  if (!base || !isLoopbackHttpUrl(input.baseUrl)) return finish('manual-required', 'The Preview URL must be a loopback http(s) address (127.0.0.1, localhost or [::1]) with no credentials.');
  const declaredError = validDeclaredParams(declaredParams);
  if (declaredError) return finish('manual-required', declaredError);
  if (!input.readySelector.trim()) return finish('manual-required', 'A ready selector is required to verify the page. Auto Detect can find one, or enter one in Advanced Options.');
  if (input.framework === 'unsupported') return finish('unsupported', 'The framework is not supported for live preview. Use the explicit routes only after support exists.');

  const maxProbes = input.maxProbes ?? MAX_PROBES_DEFAULT;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), input.timeoutMs ?? TOTAL_TIMEOUT_DEFAULT);
  try {
    // Identical URLs (for example the baseline and an LTR candidate) are loaded once.
    const cache = new Map<string, ProbeResult>();
    const probe = async (url: string): Promise<ProbeResult> => {
      const cached = cache.get(url);
      if (cached) return cached;
      if (probes.length >= maxProbes) return { ok: false, reason: 'PROBE_BUDGET_EXHAUSTED' };
      if (deadline.signal.aborted) return { ok: false, reason: 'DETECTION_TIMEOUT' };
      let result: ProbeResult;
      try { result = await input.prober(url, deadline.signal); } catch (error) { result = { ok: false, reason: error instanceof Error ? error.message : 'PROBE_FAILED' }; }
      if (result.ok && new URL(result.finalUrl).origin !== base.origin) result = { ok: false, reason: 'REDIRECT_LEFT_ORIGIN' };
      probes.push(result.ok
        ? { url, ok: true, dir: result.dir, ready: result.ready }
        : { url, ok: false, reason: result.reason });
      cache.set(url, result);
      return result;
    };

    const baseline = await probe(withParams(base, declaredParams).href);
    if (!baseline.ok) return finish('manual-required', `The Preview URL could not be loaded (${baseline.reason}). Start the application and try again, or enter explicit routes.`);
    if (!baseline.ready) return finish('manual-required', 'The ready selector is not visible on the Preview URL. Check the selector, or enter explicit routes.');

    let detected: { mechanism: DirectionMechanism; ltrUrl: string; rtlUrl: string } | undefined;
    for (const mechanism of candidateMechanisms(base)) {
      if (deadline.signal.aborted || probes.length >= maxProbes) break;
      const ltrUrl = urlFor(base, mechanism, 'ltr', declaredParams);
      const rtlUrl = urlFor(base, mechanism, 'rtl', declaredParams);
      const ltr = await probe(ltrUrl);
      if (!ltr.ok) continue;
      const rtl = await probe(rtlUrl);
      if (!rtl.ok) continue;
      const flips = ltr.dir === 'ltr' && rtl.dir === 'rtl';
      if (!flips || !ltr.ready || !rtl.ready) continue;
      // Confirmation: same number of ready elements in both modes, and neither mode was redirected to another route.
      const sameStructure = ltr.readyCount === rtl.readyCount && ltr.readyCount > 0;
      const sameRoute = samePath(ltrUrl, ltr.finalUrl) && samePath(rtlUrl, rtl.finalUrl);
      if (sameStructure && sameRoute) {
        return finish('direction-verified', `${DIRECTION_WORDING}. The ${describe(mechanism)} switch changes html[dir] between LTR and RTL, and the ready selector matches the same structure in both.`, {
          mechanism, ltrUrl, rtlUrl,
        });
      }
      detected ??= { mechanism, ltrUrl, rtlUrl };
    }

    if (detected) {
      return finish('detected', `The ${describe(detected.mechanism)} switch changes html[dir], but the confirmation did not match. Confirm the routes, or enter explicit routes.`, {
        mechanism: detected.mechanism, ltrUrl: detected.ltrUrl, rtlUrl: detected.rtlUrl,
      });
    }
    if (Object.keys(declaredParams).length > 0) {
      return finish('unsupported', 'No supported direction switch changes html[dir] with the declared parameters (checked lang, locale, dir and locale paths).');
    }
    return finish('manual-required', 'No supported direction switch was found without parameters. If the application needs a parameter (for example demo=...), declare it in Advanced settings and detect again. Otherwise enter explicit routes.');
  } finally {
    clearTimeout(timer);
  }
}

function describe(mechanism: DirectionMechanism): string {
  return mechanism.kind === 'query' ? `"${mechanism.parameter}"` : 'locale path';
}

// ---- Chromium prober -------------------------------------------------------------------------------------------------

export interface BrowserProber {
  prober: Prober;
  proberFor: (readySelector: string) => Prober;
  close(): Promise<void>;
}

/**
 * One browser, one fresh context per probe. Requests to non-loopback hosts are aborted.
 * Every context is closed in a finally block, including on timeout.
 */
export async function createBrowserProber(options: { readySelector?: string; probeTimeoutMs?: number; launch?: () => Promise<Browser> } = {}): Promise<BrowserProber> {
  const browser = await (options.launch ?? (() => chromium.launch({ headless: true })))();
  const timeout = options.probeTimeoutMs ?? 10_000;
  // A prober for one ready selector. The selector is part of the call, so readiness detected at run time can be used.
  const proberFor = (readySelector: string): Prober => async (url, signal) => {
    if (signal.aborted) return { ok: false, reason: 'DETECTION_TIMEOUT' };
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    let page;
    try {
      await context.route('**/*', route => (isLoopbackHttpUrl(route.request().url()) ? route.continue() : route.abort()));
      page = await context.newPage();
      page.setDefaultTimeout(timeout);
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      if (!response || response.status() >= 400) return { ok: false, reason: `HTTP_${response?.status() ?? 'NO_RESPONSE'}` };
      // A client-rendered application mounts after the DOM is parsed: give the selector a bounded moment to appear.
      await page.locator(readySelector).first().waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined);
      const ready = await page.locator(readySelector).first().isVisible({ timeout: 1000 }).catch(() => false);
      const readyCount = await page.locator(readySelector).count().catch(() => 0);
      const dir = await page.evaluate(() => document.documentElement.getAttribute('dir')).catch(() => null);
      return { ok: true, finalUrl: page.url(), dir, readyCount, ready };
    } catch (error) {
      const message = error instanceof Error ? error.name : 'PROBE_FAILED';
      return { ok: false, reason: message === 'TimeoutError' ? 'PROBE_TIMEOUT' : 'PROBE_FAILED' };
    } finally {
      await context.close().catch(() => undefined);
    }
  };
  return {
    proberFor,
    prober: options.readySelector ? proberFor(options.readySelector) : (async (url: string, signal: AbortSignal) => ({ ok: false as const, reason: 'NO_READY_SELECTOR' })),
    close: () => browser.close().catch(() => undefined),
  };
}

// ---- Request validation for the detect endpoint ------------------------------------------------------------------------

export type DetectInputResult =
  | { ok: true; input: { baseUrl: string; readySelector: string; declaredParams: Record<string, string> } }
  | { ok: false; errors: string[] };

/** Validates the JSON body of POST /guided/detect. Pure; never fetches anything. */
export function parseDetectRequest(value: unknown): DetectInputResult {
  const errors: string[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, errors: ['The request must be a JSON object.'] };
  const body = value as Record<string, unknown>;
  const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
  if (!baseUrl || baseUrl.length > 2048) errors.push('Enter the Preview URL (up to 2048 characters).');
  else if (!isLoopbackHttpUrl(baseUrl)) errors.push('The Preview URL must be a loopback http(s) address: 127.0.0.1, localhost or [::1].');
  const readySelector = typeof body.readySelector === 'string' ? body.readySelector.trim() : '';
  // Empty means: detect the ready selector. A typed selector is the manual override.
  if (readySelector.length > 512) errors.push('The ready selector is longer than 512 characters.');
  const declaredParams: Record<string, string> = {};
  if (body.declaredParams !== undefined) {
    if (!body.declaredParams || typeof body.declaredParams !== 'object' || Array.isArray(body.declaredParams)) errors.push('Declared parameters must be an object.');
    else {
      const entries = Object.entries(body.declaredParams as Record<string, unknown>);
      if (entries.length > 8) errors.push('At most 8 declared parameters are allowed.');
      for (const [key, raw] of entries) {
        if (typeof raw !== 'string') { errors.push(`Declared parameter "${key}" must be text.`); continue; }
        declaredParams[key] = raw;
      }
    }
  }
  const declaredError = validDeclaredParams(declaredParams);
  if (declaredError) errors.push(declaredError);
  return errors.length ? { ok: false, errors } : { ok: true, input: { baseUrl, readySelector, declaredParams } };
}
