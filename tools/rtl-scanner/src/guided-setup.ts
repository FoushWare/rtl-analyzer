import { hash } from './model.js';
import type { DiscoveredApplication, DiscoveryReport, MissingRequirement } from './preview-discovery.js';

// Milestone 2 of zero-config discovery: the view model and answer validation behind the dashboard's guided setup.
// It consumes the Milestone 1 discovery report and adds no discovery of its own. It never writes a file, never starts a
// project script, and never infers a route or selector. Answers are checked here and kept only in memory by the session.

export interface GuidedApplicationView {
  readonly name: string;
  readonly root: string;
  readonly framework: DiscoveredApplication['framework'];
  readonly frameworkLabel: string;
  /** Script name and command as declared by the project. Shown for review; nothing is executed by the setup. */
  readonly devCommand?: string;
  readonly declaredPort?: number;
  /** Requirements that block this application from live preview as discovered. */
  readonly blockers: readonly { readonly code: MissingRequirement; readonly explanation: string }[];
  /** True when the discovered application can be previewed once the user supplies the missing answers. */
  readonly selectable: boolean;
}

export interface GuidedSetupView {
  readonly workspace: DiscoveryReport['workspace'];
  readonly packageManager: DiscoveryReport['packageManager'];
  readonly packageManagerAssumed: boolean;
  readonly needsSelection: boolean;
  readonly applications: readonly GuidedApplicationView[];
  /** Answers the user still has to give for the selected application, in the order they are asked. */
  readonly questions: readonly string[];
  readonly writesConfig: false;
  readonly startsScripts: false;
}

export interface GuidedAnswers {
  readonly application: string;
  readonly ltrRoute: string;
  readonly rtlRoute: string;
  readonly readySelector: string;
}

export type GuidedValidation = { readonly ok: true; readonly answers: GuidedAnswers } | { readonly ok: false; readonly errors: readonly string[] };

const FRAMEWORK_LABEL: Record<DiscoveredApplication['framework'], string> = {
  vite: 'Vite',
  next: 'Next.js',
  unknown: 'Not detected',
};

const EXPLANATION: Record<MissingRequirement, string> = {
  PREVIEW_CONFIG_MISSING: 'No preview configuration exists yet. The setup collects the answers without writing one.',
  VITE_CONFIG_MISSING: 'No Vite configuration that imports "vite" was found. Live preview needs a Vite or Nx-Vite application.',
  DEV_SCRIPT_MISSING: 'No "dev" script starts this application. Add one so RTL Analyzer knows what to run.',
  RTL_ROUTE_UNKNOWN: 'The route that shows the page is not declared anywhere the analyzer can read, so it must be entered.',
  READY_SELECTOR_UNKNOWN: 'The analyzer cannot tell when the page is ready. Enter a selector that exists once the page has loaded.',
  FRAMEWORK_UNSUPPORTED_FOR_PREVIEW: 'Next.js is not supported for live preview in this release. The static report still works.',
};

// Questions that every previewable application needs answered. Route and selector are never inferred.
const ANSWERS_NEEDED = [
  'Which application to preview',
  'The LTR route, for example /dashboard',
  'The RTL route, for example /dashboard?lang=ar',
  'A ready selector that exists when the page has loaded',
];

const BLOCKING: readonly MissingRequirement[] = ['VITE_CONFIG_MISSING', 'FRAMEWORK_UNSUPPORTED_FOR_PREVIEW', 'DEV_SCRIPT_MISSING'];

function viewOf(application: DiscoveredApplication): GuidedApplicationView {
  const blockers = application.missing
    .filter(code => BLOCKING.includes(code))
    .map(code => ({ code, explanation: EXPLANATION[code] }));
  return {
    name: application.name,
    root: application.root,
    framework: application.framework,
    frameworkLabel: FRAMEWORK_LABEL[application.framework],
    ...(application.devScript ? { devCommand: application.devScript.command } : {}),
    ...(application.declaredPort !== undefined ? { declaredPort: application.declaredPort } : {}),
    blockers,
    selectable: blockers.length === 0,
  };
}

/** Builds what the dashboard shows: every discovered application, its framework and command, and what blocks it. */
export function summarizeForSetup(report: DiscoveryReport): GuidedSetupView {
  const applications = report.applications.map(viewOf);
  return {
    workspace: report.workspace,
    packageManager: report.packageManager,
    packageManagerAssumed: report.packageManagerAssumed,
    needsSelection: report.needsSelection,
    applications,
    questions: ANSWERS_NEEDED,
    writesConfig: false,
    startsScripts: false,
  };
}

// A route is a path on the same origin: it starts with "/", has no scheme or host, and has no whitespace or traversal.
const ROUTE = /^\/[^\s\\]*$/;
const SELECTOR = /^[A-Za-z0-9_\-#.\s>+~:()[\]="',*]+$/;
const MAX_LENGTH = 200;

function routeError(label: string, value: string): string | undefined {
  if (!value) return `${label} is required. Enter a path that starts with /.`;
  if (value.length > MAX_LENGTH) return `${label} is longer than ${MAX_LENGTH} characters.`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return `${label} must be a path on this application, not a full URL.`;
  if (!ROUTE.test(value)) return `${label} must start with / and contain no spaces.`;
  if (value.includes('..')) return `${label} must not contain "..".`;
  return undefined;
}

/**
 * Validates the answers a user typed. The application must be one that was discovered and is selectable; a value that
 * is blank, too long, or not a same-origin path is refused with the reason, so the user can correct it.
 */
export function validateAnswers(report: DiscoveryReport, input: unknown): GuidedValidation {
  const errors: string[] = [];
  const record = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const text = (key: string) => (typeof record[key] === 'string' ? (record[key] as string).trim() : '');
  const application = text('application');
  const ltrRoute = text('ltrRoute');
  const rtlRoute = text('rtlRoute');
  const readySelector = text('readySelector');

  const chosen = report.applications.find(app => app.name === application);
  if (!application) errors.push('Select the application to preview.');
  else if (!chosen) errors.push(`"${application}" is not an application discovered in this project.`);
  else {
    const view = viewOf(chosen);
    for (const blocker of view.blockers) errors.push(`${view.name}: ${blocker.explanation}`);
  }

  for (const [label, value] of [['The LTR route', ltrRoute], ['The RTL route', rtlRoute]] as const) {
    const problem = routeError(label, value);
    if (problem) errors.push(problem);
  }
  if (!readySelector) errors.push('A ready selector is required. Enter a CSS selector that exists once the page has loaded.');
  else if (readySelector.length > MAX_LENGTH) errors.push(`The ready selector is longer than ${MAX_LENGTH} characters.`);
  else if (!SELECTOR.test(readySelector)) errors.push('The ready selector contains characters that are not allowed in a CSS selector.');

  if (errors.length) return { ok: false, errors };
  return { ok: true, answers: { application, ltrRoute, rtlRoute, readySelector } };
}


/** Most applications one approved plan may start. Keeps the companion configuration and port search bounded. */
export const MAX_PLANNED_APPLICATIONS = 4;

/**
 * Answers for one or more applications (B1). A single application is a one-element list. Duplicates are refused, and
 * each entry is checked by the same rules as a single answer.
 */
export type GuidedAnswerSetValidation = { readonly ok: true; readonly answers: readonly GuidedAnswers[] } | { readonly ok: false; readonly errors: readonly string[] };

export function validateAnswerSet(report: DiscoveryReport, input: unknown): GuidedAnswerSetValidation {
  const record = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
  const list: unknown[] = record && Array.isArray(record.applications) ? record.applications : [input];
  if (list.length === 0) return { ok: false, errors: ['Select at least one application to preview.'] };
  if (list.length > MAX_PLANNED_APPLICATIONS) return { ok: false, errors: [`Select at most ${MAX_PLANNED_APPLICATIONS} applications for one preview.`] };
  const errors: string[] = [];
  const answers: GuidedAnswers[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const result = validateAnswers(report, item);
    if (!result.ok) { errors.push(...result.errors); continue; }
    if (seen.has(result.answers.application)) { errors.push(`"${result.answers.application}" is selected more than once.`); continue; }
    seen.add(result.answers.application);
    answers.push(result.answers);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, answers };
}

// ---------------------------------------------------------------------------------------------------------------------
// Milestone 3: the generated preview plan. Built only from discovered facts (Milestone 1) and checked answers (Milestone
// 2). The configuration exists in memory and is passed to the companion through its environment; no file is written.

/** Ports the preview system owns: the companion, the dashboard and the candidate range. Never offered to an original app. */
const RESERVED_PORTS = new Set<number>([4318, 4320, ...Array.from({ length: 11 }, (_, i) => 4202 + i)]);
const ORIGINAL_PORT_SEARCH = Array.from({ length: 80 }, (_, i) => 4220 + i);

export interface GuidedPlan {
  readonly application: string;
  readonly script: string;
  readonly command: string;
  readonly port: number;
  readonly origin: string;
  /** The whole approved configuration (every application of the plan). Shared by each entry of one plan. */
  readonly configText: string;
  /** Digest of the exact configuration text. The approval is bound to it, and the companion reports it back. */
  readonly configDigest: string;
  readonly path: string;
  readonly ltrRoute: string;
  readonly rtlRoute: string;
  readonly readySelector: string;
  readonly writes: readonly string[];
}

export type GuidedPlanResult = { readonly ok: true; readonly plan: GuidedPlan } | { readonly ok: false; readonly errors: readonly string[] };

/** B1: one approved plan over one or more applications. Its digest covers every route, selector and port in it. */
export interface GuidedPlanSet {
  /** One entry per application, in the order the answers were given. Each entry carries the set's digest. */
  readonly plans: readonly GuidedPlan[];
  readonly configText: string;
  readonly configDigest: string;
  readonly writes: readonly string[];
}

export type GuidedPlanSetResult = { readonly ok: true; readonly set: GuidedPlanSet } | { readonly ok: false; readonly errors: readonly string[] };

export interface GuidedPlanDependencies {
  /** True when nothing listens on the loopback port. */
  readonly probePort: (port: number) => Promise<boolean>;
}

/** Identifier the preview configuration uses for an application: lower-case letters, digits and dashes. */
export function applicationId(name: string): string {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  const id = /^[a-z]/.test(cleaned) ? cleaned : `app-${cleaned}`;
  return id.slice(0, 50);
}

/** Scan facts the plan may use. Only evidence the scan already recorded; nothing is inferred from source here. */
export interface PlanFinding { readonly ruleId: string; readonly sourceMechanism: string; readonly path: string; readonly context: string }

/**
 * Target mappings derived from reliable evidence only: a CSS physical finding whose context is a plain class rule
 * (`stylesheet/.name`). The class is the source selector and the target selector; the runtime then counts the rendered
 * targets and refuses to verify anything that is not exactly one. Non-class or non-CSS findings get no mapping.
 */
export function derivedMappings(findings: readonly PlanFinding[], application: string) {
  const seen = new Map<string, { source: string; sourceSelector: string; targetSelector: string; routes: { application: string; route: string }[] }>();
  for (const f of findings) {
    if (f.ruleId !== 'RTL.CSS.PHYSICAL' || f.sourceMechanism !== 'css' || !f.path.endsWith('.css')) continue;
    const match = /^stylesheet\/(\.[A-Za-z_][\w-]*)$/.exec(f.context);
    if (!match) continue;
    const key = JSON.stringify([f.path, match[1]]);
    if (!seen.has(key)) seen.set(key, { source: f.path, sourceSelector: match[1], targetSelector: match[1], routes: [{ application, route: 'page' }] });
  }
  return [...seen.values()];
}

/** Checks one application's plan facts. Returns reasons, in the order the user can act on them. */
function applicationPlanErrors(app: DiscoveredApplication, answers: GuidedAnswers): string[] {
  const errors: string[] = [];
  if (app.framework !== 'vite' || !app.viteConfig) errors.push(`${app.name}: live preview needs a Vite configuration that imports "vite".`);
  if (!app.entry) errors.push(`${app.name}: index.html does not name a module entry (<script type="module" src="…">), so there is nothing to load.`);
  if (!app.devScript) errors.push(`${app.name}: no development script was found.`);
  // A single-app project runs its own package.json from the project root, so its script is a workspace script there.
  else if (app.devScript.source !== 'workspace' && app.root !== '.') errors.push(`${app.name}: its "dev" script is inside the application folder. Live preview runs scripts from the project root in this release; add a workspace script that starts it.`);
  const ltr = new URL(answers.ltrRoute, 'http://127.0.0.1');
  const rtl = new URL(answers.rtlRoute, 'http://127.0.0.1');
  if (ltr.pathname !== rtl.pathname) errors.push(`${app.name}: the LTR and RTL routes must show the same page path and may differ only in their query, for example /invoices and /invoices?lang=ar.`);
  if (!/^\/[a-zA-Z0-9/_-]*$/.test(ltr.pathname)) errors.push(`${app.name}: the page path may contain only letters, digits, "/", "_" and "-".`);
  return errors;
}

/**
 * Plans the preview for one or more selected applications as one approved set (B1). It refuses, with reasons, anything
 * that is not reliable: a package manager other than npm, a script that lives in the application folder, a route pair
 * with different page paths, two applications with the same preview identifier, or no free port. Ports are distinct
 * across the set. The whole configuration is checked by the same eligibility rules the rtl-preview.config.json path uses.
 */
export async function planGuidedStartSet(report: DiscoveryReport, root: string, answerList: readonly GuidedAnswers[], deps: GuidedPlanDependencies, inspect: (root: string, configText: string) => Promise<{ eligible: boolean; failure?: { message: string } }>, findings: readonly PlanFinding[] = []): Promise<GuidedPlanSetResult> {
  if (answerList.length === 0 || answerList.length > MAX_PLANNED_APPLICATIONS) return { ok: false, errors: [`Select between 1 and ${MAX_PLANNED_APPLICATIONS} applications for one preview.`] };
  const errors: string[] = [];
  if (report.packageManager !== 'npm') errors.push(`Live preview starts projects with npm in this release; this project uses ${report.packageManager}.`);
  const chosen: { app: DiscoveredApplication; answers: GuidedAnswers }[] = [];
  for (const answers of answerList) {
    const app = report.applications.find(a => a.name === answers.application);
    if (!app) { errors.push(`"${answers.application}" is not an application discovered in this project.`); continue; }
    if (chosen.some(c => c.app.name === app.name)) { errors.push(`"${app.name}" is selected more than once.`); continue; }
    errors.push(...applicationPlanErrors(app, answers));
    chosen.push({ app, answers });
  }
  if (errors.length) return { ok: false, errors };

  // Ports are allocated in order; a port already given to an earlier application of this set is never offered again.
  const ports: number[] = [];
  for (const { app } of chosen) {
    const candidates = [app.declaredPort, ...ORIGINAL_PORT_SEARCH].filter((p): p is number => p !== undefined && !RESERVED_PORTS.has(p) && !ports.includes(p));
    let port: number | undefined;
    for (const candidate of candidates) {
      if (await deps.probePort(candidate)) { port = candidate; break; }
    }
    if (port === undefined) return { ok: false, errors: [`No free port is available for ${app.name}. Stop the process using the port and try again.`] };
    ports.push(port);
  }

  const identifiers = chosen.map(c => applicationId(c.app.name));
  const duplicate = identifiers.find((id, index) => identifiers.indexOf(id) !== index);
  if (duplicate !== undefined) return { ok: false, errors: [`Two selected applications share the preview identifier "${duplicate}". Preview them one at a time.`] };

  const applications: Record<string, unknown> = {};
  // One mapping per source and selector. Two applications that share a stylesheet get one mapping naming both routes, since
  // the configuration rejects a duplicate mapping as ambiguous.
  const merged = new Map<string, { source: string; sourceSelector: string; targetSelector: string; routes: { application: string; route: string }[] }>();
  chosen.forEach(({ app, answers }, index) => {
    const id = identifiers[index];
    const ltr = new URL(answers.ltrRoute, 'http://127.0.0.1');
    applications[id] = {
      viteConfig: app.viteConfig,
      entry: app.entry,
      originalOrigin: `http://127.0.0.1:${ports[index]}`,
      readySelector: answers.readySelector,
      dataAdapter: 'none',
      startupScript: app.devScript!.name,
      routes: [{ id: 'page', path: ltr.pathname, ltr: answers.ltrRoute, rtl: answers.rtlRoute }],
    };
    for (const mapping of derivedMappings(findings, id)) {
      const key = JSON.stringify([mapping.source, mapping.sourceSelector]);
      const existing = merged.get(key);
      if (existing) existing.routes.push(...mapping.routes);
      else merged.set(key, { ...mapping, routes: [...mapping.routes] });
    }
  });
  const mappings = [...merged.values()];
  const configText = JSON.stringify({ schemaVersion: 1, applications, mappings }, null, 2);
  const verdict = await inspect(root, configText);
  if (!verdict.eligible) return { ok: false, errors: [verdict.failure?.message ?? 'The generated preview configuration is not supported for this project.'] };

  const configDigest = hash(`preview-config\0${configText}`);
  const writes = ['Generated runtime files under .rtl-preview/ and .rtl-vite-cache/ in the project. They are kept after the preview stops and are safe to delete.'];
  const plans: GuidedPlan[] = chosen.map(({ app, answers }, index) => {
    const ltr = new URL(answers.ltrRoute, 'http://127.0.0.1');
    return {
      application: app.name,
      script: app.devScript!.name,
      command: `npm run ${app.devScript!.name} -- --host 127.0.0.1 --port ${ports[index]} --strictPort`,
      port: ports[index],
      origin: `http://127.0.0.1:${ports[index]}`,
      configText,
      configDigest,
      path: ltr.pathname,
      ltrRoute: answers.ltrRoute,
      rtlRoute: answers.rtlRoute,
      readySelector: answers.readySelector,
      writes,
    };
  });
  return { ok: true, set: { plans, configText, configDigest, writes } };
}

/**
 * Plans the preview for one selected application. The result is the single entry of the one-application set, so a
 * single-application plan and its digest are unchanged from before multi-application support.
 */
export async function planGuidedStart(report: DiscoveryReport, root: string, input: unknown, deps: GuidedPlanDependencies, inspect: (root: string, configText: string) => Promise<{ eligible: boolean; failure?: { message: string } }>, findings: readonly PlanFinding[] = []): Promise<GuidedPlanResult> {
  const answers = validateAnswers(report, input);
  if (!answers.ok) return { ok: false, errors: answers.errors };
  const set = await planGuidedStartSet(report, root, [answers.answers], deps, inspect, findings);
  if (!set.ok) return set;
  return { ok: true, plan: set.set.plans[0] };
}
