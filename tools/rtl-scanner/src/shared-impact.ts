// B4: which applications a change can affect, and whether Apply may proceed. Pure: it reads paths and decisions only and
// never touches the filesystem. A path inside one application folder affects that application. A path outside every
// application folder is shared (for example a library); its effect on each application is not known from the folders
// alone, so every application is listed as affected and the user must acknowledge that exact list before Apply.

/** One selected application and its repository-relative folder ('.' when the application is the whole project). */
export interface ApplicationScope {
  readonly application: string;
  readonly root: string;
}

export type ChangeImpact =
  /** Every change is inside the folder of one of the applications listed. */
  | { readonly kind: 'application'; readonly applications: readonly string[] }
  /** At least one change is outside every application folder, so every listed application may be affected. */
  | { readonly kind: 'shared'; readonly applications: readonly string[]; readonly sharedPaths: readonly string[] }
  /** The impact cannot be determined: a path is empty, absolute, traverses upward, or no application is selected. */
  | { readonly kind: 'unknown'; readonly reason: string };

function normalizeRoot(root: string): string {
  return root.replace(/^\.\/+/, '').replace(/\/+$/, '');
}

function invalidPath(path: string): string | undefined {
  if (path.length === 0) return 'an empty path';
  if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)) return `an absolute path (${path})`;
  if (path.includes('\\') || path.includes('\0')) return `a path with backslashes or NUL characters (${path})`;
  if (path.split('/').some(part => part === '..')) return `a path that leaves the project (${path})`;
  return undefined;
}

/**
 * Lists every application a set of changed paths can affect. Duplicated paths and roots are harmless. The result is
 * `unknown` when there is no application to compare against or a path cannot be placed in the project.
 */
export function impactOfChanges(paths: readonly string[], applications: readonly ApplicationScope[]): ChangeImpact {
  if (applications.length === 0) return { kind: 'unknown', reason: 'No application is selected, so the impact of the change cannot be listed.' };
  if (paths.length === 0) return { kind: 'unknown', reason: 'The change names no file, so its impact cannot be listed.' };
  const scopes = applications.map(app => ({ application: app.application, root: normalizeRoot(app.root) }));
  const affected = new Set<string>();
  const shared: string[] = [];
  for (const path of paths) {
    const problem = invalidPath(path);
    if (problem) return { kind: 'unknown', reason: `The change names ${problem}.` };
    const owners = scopes.filter(scope => scope.root === '' || scope.root === '.' || path === scope.root || path.startsWith(`${scope.root}/`));
    if (owners.length === 0) { shared.push(path); for (const scope of scopes) affected.add(scope.application); continue; }
    // The most specific folder wins when application folders nest; the others are not affected by this file.
    const owner = owners.reduce((best, scope) => (scope.root.length > best.root.length ? scope : best));
    affected.add(owner.application);
  }
  const applicationsAffected = scopes.map(scope => scope.application).filter(application => affected.has(application));
  if (shared.length === 0) return { kind: 'application', applications: applicationsAffected };
  return { kind: 'shared', applications: applicationsAffected, sharedPaths: shared };
}

export type ApplyRefusal = 'IMPACT_UNKNOWN' | 'VALIDATION_NOT_PASSED' | 'SHARED_IMPACT_NOT_ACKNOWLEDGED';

export interface ApplyPolicyInput {
  readonly impact: ChangeImpact;
  /** The validation result for this change. Apply needs `passed`. */
  readonly validation: 'passed' | 'failed' | 'not-run';
  /** The applications the user explicitly acknowledged for a shared change. Must include every affected application. */
  readonly acknowledgedApplications?: readonly string[];
}

export type ApplyDecision =
  | { readonly ok: true; readonly applications: readonly string[] }
  | { readonly ok: false; readonly code: ApplyRefusal; readonly message: string; readonly applications: readonly string[] };

/**
 * The approved Apply rule for multiple applications (B4). Apply is refused when the impact is unknown or the validation
 * did not pass. A shared change also needs the user's acknowledgement of every affected application. Nothing else is
 * permitted here: the digest and rollback rules of the single-application flow are unchanged.
 */
export function decideApply(input: ApplyPolicyInput): ApplyDecision {
  if (input.impact.kind === 'unknown') return { ok: false, code: 'IMPACT_UNKNOWN', message: `Apply is refused: ${input.impact.reason}`, applications: [] };
  const applications = input.impact.applications;
  if (input.validation !== 'passed') return { ok: false, code: 'VALIDATION_NOT_PASSED', message: 'Apply is refused: validation has not passed for this change.', applications };
  if (input.impact.kind === 'shared') {
    const acknowledged = new Set(input.acknowledgedApplications ?? []);
    const missing = applications.filter(application => !acknowledged.has(application));
    if (missing.length > 0) {
      return { ok: false, code: 'SHARED_IMPACT_NOT_ACKNOWLEDGED', message: `This shared change affects ${applications.join(', ')}. Acknowledge each of them before Apply.`, applications };
    }
  }
  return { ok: true, applications };
}
