import { detectDirection, type DetectionResult, type Prober } from './locale-detection.js';
import { detectReadiness, type ReadinessProber, type ReadinessResult } from './readiness-detection.js';

// A2 (v0.8.0): one Auto Detect run. A typed Ready Selector is the manual override and is used as given. Without one,
// the selector is detected and must be verified; an unverified page is never treated as ready. The direction check
// then runs with that selector, so a direction is verified only on a page that is actually ready.

export type ReadinessSource = 'manual' | 'detected' | 'none';

export interface AutoDetectInput {
  baseUrl: string;
  /** Typed by the user, or empty to detect. */
  readySelector: string;
  declaredParams: Record<string, string>;
}

export interface AutoDetectResult extends DetectionResult {
  readiness: { source: ReadinessSource; selector: string; reason: string };
}

export interface AutoDetectDeps {
  /** Direction prober bound to the ready selector in use (typed or detected). */
  directionProberFor: (readySelector: string) => Prober;
  readinessProber: ReadinessProber;
  maxProbes?: number;
  timeoutMs?: number;
}

/** URLs that readiness must hold for: the base page with the declared parameters. Direction is checked separately. */
function withParams(baseUrl: string, params: Record<string, string>): string {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.href;
}

export async function runAutoDetect(input: AutoDetectInput, deps: AutoDetectDeps): Promise<AutoDetectResult> {
  const typed = input.readySelector.trim();
  let selector = typed;
  let readiness: AutoDetectResult['readiness'];

  if (typed) {
    readiness = { source: 'manual', selector: typed, reason: 'Using the Ready Selector you entered.' };
  } else {
    const verified: ReadinessResult = await detectReadiness({
      urls: [withParams(input.baseUrl, input.declaredParams)],
      prober: deps.readinessProber,
    });
    if (verified.status !== 'verified') {
      return {
        status: 'manual-required',
        reason: verified.reason + ' Direction was not checked.',
        declaredParams: input.declaredParams,
        probes: verified.loads.map(load => ({ url: load.url, ok: load.ok, reason: load.reason })),
        readiness: { source: 'none', selector: '', reason: verified.reason },
      };
    }
    selector = verified.selector;
    readiness = { source: 'detected', selector, reason: verified.reason };
  }

  const direction = await detectDirection({
    baseUrl: input.baseUrl,
    readySelector: selector,
    declaredParams: input.declaredParams,
    prober: deps.directionProberFor(selector),
    maxProbes: deps.maxProbes,
    timeoutMs: deps.timeoutMs,
  });
  return { ...direction, readiness };
}
