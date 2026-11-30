import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

// Milestone 1 of zero-config discovery: a read-only report of what the project itself declares. It never runs a
// script, installs anything, writes a file, or invents a route, selector or mapping. Each application lists the
// requirements that are still missing, so the dashboard and CLI can say exactly what is needed instead of a generic
// "unavailable". The existing rtl-preview.config.json path is unchanged and remains the only source of a runnable
// preview until a later milestone.

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';
export type WorkspaceKind = 'nx' | 'single' | 'unknown';
export type ApplicationFramework = 'vite' | 'next' | 'unknown';

export type MissingRequirement =
  | 'PREVIEW_CONFIG_MISSING'
  | 'VITE_CONFIG_MISSING'
  | 'DEV_SCRIPT_MISSING'
  | 'RTL_ROUTE_UNKNOWN'
  | 'READY_SELECTOR_UNKNOWN'
  | 'FRAMEWORK_UNSUPPORTED_FOR_PREVIEW';

export interface DiscoveredApplication {
  /** Application name: the Nx project name, or the package name for a single-app repository. */
  readonly name: string;
  /** Path of the application root, relative to the project root. `.` for a single-app repository. */
  readonly root: string;
  readonly framework: ApplicationFramework;
  /** Vite config file relative to the project root, when one imports `vite`. */
  readonly viteConfig?: string;
  /** Port declared in the Vite config (`server.port`). Absent when the config does not declare one. */
  readonly declaredPort?: number;
  /** Project-relative module entry named by index.html (`<script type="module" src>`). Read from evidence, never guessed. */
  readonly entry?: string;
  /** Script name and command text of the development script. Reported as declared; nothing is executed. */
  readonly devScript?: { readonly name: string; readonly command: string; readonly source: 'application' | 'workspace' };
  readonly missing: readonly MissingRequirement[];
}

export interface DiscoveryReport {
  readonly packageManager: PackageManager;
  /** True when no lockfile was found and npm is assumed. */
  readonly packageManagerAssumed: boolean;
  readonly workspace: WorkspaceKind;
  readonly existingPreviewConfig: boolean;
  readonly applications: readonly DiscoveredApplication[];
  /** More than one application: the user must select which one to preview. */
  readonly needsSelection: boolean;
}

const VITE_CONFIG_NAMES = ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cjs', 'vite.config.cts'];
const NEXT_CONFIG_NAMES = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.cjs', 'next.config.json'];
const VITE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["']vite["']/;
const SERVER_PORT = /server\s*:\s*\{[^}]*?\bport\s*:\s*(\d{2,5})/s;

const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

async function isFile(path: string): Promise<boolean> {
  try { return (await lstat(path)).isFile(); } catch { return false; }
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

function scriptsOf(pkg: Record<string, unknown> | undefined): Record<string, string> {
  const scripts = pkg?.scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return {};
  return Object.fromEntries(Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

async function detectPackageManager(root: string): Promise<{ name: PackageManager; assumed: boolean }> {
  for (const [file, name] of LOCKFILES) if (await isFile(join(root, file))) return { name, assumed: false };
  return { name: 'npm', assumed: true };
}

async function firstExisting(root: string, names: readonly string[]): Promise<string | undefined> {
  for (const name of names) if (await isFile(join(root, name))) return name;
  return undefined;
}

/** Reads the module entry from index.html, relative to the application root. Returns undefined unless it is a plain relative path. */
async function readEntry(dir: string, appRoot: string): Promise<string | undefined> {
  const html = await readFile(join(dir, 'index.html'), 'utf8').catch(() => '');
  const match = /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/i.exec(html);
  if (!match) return undefined;
  const src = match[1].replace(/^\//, '');
  if (!/^[\w@.\/-]+$/.test(src) || src.split('/').includes('..')) return undefined;
  return appRoot === '.' ? src : `${appRoot}/${src}`;
}

/**
 * The script that starts this application. An application-level `dev` wins. A workspace script is used only when it
 * is this application's own (`dev:<name>`) or names its Nx target (`nx run <name>:dev`), so a root `dev` that starts
 * one app is never attributed to another.
 */
function workspaceDevScript(name: string, appRoot: string, ownScripts: Record<string, string>, rootScripts: Record<string, string>) {
  if (ownScripts.dev !== undefined) return { name: 'dev', command: ownScripts.dev, source: 'application' as const };
  const named = rootScripts[`dev:${name}`];
  if (named !== undefined) return { name: `dev:${name}`, command: named, source: 'workspace' as const };
  const root = rootScripts.dev;
  const targets = new RegExp(`(?:^|\\s)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:dev(?:\\s|$)`);
  if (root !== undefined && appRoot !== '.' && targets.test(root)) return { name: 'dev', command: root, source: 'workspace' as const };
  return undefined;
}

/** Inspects one application root. `appRoot` is relative to `projectRoot`. */
async function inspectApplication(projectRoot: string, name: string, appRoot: string, rootScripts: Record<string, string>): Promise<DiscoveredApplication> {
  const dir = appRoot === '.' ? projectRoot : join(projectRoot, appRoot);
  const missing: MissingRequirement[] = [];
  const nextConfig = await firstExisting(dir, NEXT_CONFIG_NAMES);
  const viteName = await firstExisting(dir, VITE_CONFIG_NAMES);
  let viteConfig: string | undefined;
  let declaredPort: number | undefined;
  if (viteName) {
    const source = await readFile(join(dir, viteName), 'utf8').catch(() => '');
    if (VITE_IMPORT.test(source)) {
      viteConfig = appRoot === '.' ? viteName : `${appRoot}/${viteName}`;
      const port = SERVER_PORT.exec(source);
      if (port) declaredPort = Number(port[1]);
    }
  }
  const ownScripts = scriptsOf(await readJson(join(dir, 'package.json')));
  const devScript = workspaceDevScript(name, appRoot, ownScripts, rootScripts);

  const framework: ApplicationFramework = viteConfig ? 'vite' : nextConfig ? 'next' : 'unknown';
  if (framework === 'next') missing.push('FRAMEWORK_UNSUPPORTED_FOR_PREVIEW');
  if (framework !== 'next' && !viteConfig) missing.push('VITE_CONFIG_MISSING');
  if (!devScript) missing.push('DEV_SCRIPT_MISSING');
  // Routes and ready selectors are never inferred from source. They must be declared by the user.
  missing.push('RTL_ROUTE_UNKNOWN', 'READY_SELECTOR_UNKNOWN');
  const entry = await readEntry(dir, appRoot);
  return {
    name,
    root: appRoot,
    framework,
    ...(viteConfig ? { viteConfig } : {}),
    ...(declaredPort !== undefined ? { declaredPort } : {}),
    ...(devScript ? { devScript } : {}),
    ...(entry ? { entry } : {}),
    missing,
  };
}

/** Read-only discovery of the project's workspace, package manager, applications and what each still lacks. */
export async function discoverProject(projectRoot: string): Promise<DiscoveryReport> {
  const pm = await detectPackageManager(projectRoot);
  const rootPackage = await readJson(join(projectRoot, 'package.json'));
  const rootScripts = scriptsOf(rootPackage);
  const existingPreviewConfig = await isFile(join(projectRoot, 'rtl-preview.config.json'));
  const isNx = (await isFile(join(projectRoot, 'nx.json'))) || (await isFile(join(projectRoot, 'project.json')));

  const applications: DiscoveredApplication[] = [];
  let workspace: WorkspaceKind = 'unknown';
  if (isNx) {
    workspace = 'nx';
    const appsDir = join(projectRoot, 'apps');
    const entries = await readdir(appsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.filter(item => item.isDirectory()).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const project = await readJson(join(appsDir, entry.name, 'project.json'));
      if (!project || project.projectType !== 'application') continue;
      const projectName = typeof project.name === 'string' ? project.name : entry.name;
      applications.push(await inspectApplication(projectRoot, projectName, `apps/${entry.name}`, rootScripts));
    }
  } else if (rootPackage) {
    workspace = 'single';
    applications.push(await inspectApplication(projectRoot, typeof rootPackage.name === 'string' ? rootPackage.name : basename(projectRoot), '.', rootScripts));
  }

  return {
    packageManager: pm.name,
    packageManagerAssumed: pm.assumed,
    workspace,
    existingPreviewConfig,
    applications,
    needsSelection: applications.length > 1,
  };
}

const LABELS: Record<MissingRequirement, string> = {
  PREVIEW_CONFIG_MISSING: 'rtl-preview.config.json is not present',
  VITE_CONFIG_MISSING: 'no Vite configuration that imports "vite" was found',
  DEV_SCRIPT_MISSING: 'no "dev" script was found in package.json',
  RTL_ROUTE_UNKNOWN: 'no LTR/RTL route is declared (routes are not inferred from source)',
  READY_SELECTOR_UNKNOWN: 'no ready selector is declared',
  FRAMEWORK_UNSUPPORTED_FOR_PREVIEW: 'the framework is not supported for live preview',
};

/** Human-readable requirement lines for one application, in the order the user should fix them. */
export function describeMissing(application: DiscoveredApplication): string[] {
  return application.missing.map(code => LABELS[code]);
}
