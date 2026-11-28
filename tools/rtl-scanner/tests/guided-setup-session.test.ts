import { mkdir, mkdtemp, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DashboardSession } from '../src/dashboard-session.js';
import { discoverProject } from '../src/preview-discovery.js';

// Endpoint behaviour of the guided setup: read-only discovery, origin and session-secret checks, answer validation,
// in-memory answers, and no project file written.

async function nxProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rtl-guided-session-'));
  const files: Record<string, unknown> = {
    'nx.json': {},
    'package.json': { name: 'workspace', scripts: { dev: 'nx run invoicing:dev' } },
    'apps/invoicing/project.json': { name: 'invoicing', projectType: 'application' },
    'apps/procurement/project.json': { name: 'procurement', projectType: 'application' },
  };
  for (const [path, value] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), JSON.stringify(value));
  }
  await writeFile(join(root, 'apps/invoicing/vite.config.ts'), "import { defineConfig } from 'vite';\nexport default defineConfig({ server: { port: 4200 } });\n");
  await writeFile(join(root, 'apps/procurement/vite.config.ts'), "import { defineConfig } from 'vite';\nexport default defineConfig({});\n");
  return root;
}

async function startSession(root: string, withGuided = true) {
  const dir = await mkdtemp(join(tmpdir(), 'rtl-guided-dash-'));
  await writeFile(join(dir, 'rtl-report-dashboard.html'), '<!doctype html><html><body><main>report</main></body></html>');
  const session = new DashboardSession({
    dashboardDir: dir,
    port: 0,
    ...(withGuided ? { guided: { root, discover: discoverProject } } : {}),
  });
  await session.listen();
  const origin = `http://127.0.0.1:${new URL(session.url).port}`;
  const html = await (await fetch(session.url)).text();
  const secret = JSON.parse(/window\.__RTL_PREVIEW_SESSION__=(\{.*?\});<\/script>/.exec(html)?.[1] ?? '{}').secret as string | undefined;
  return { session, origin, secret };
}

const valid = { application: 'invoicing', ltrRoute: '/invoices', rtlRoute: '/invoices?demo=unmigrated-rtl&lang=ar', readySelector: '.brand' };

describe('guided setup endpoints', () => {
  it('GET returns the discovered applications, the start command and no answers, and writes nothing', async () => {
    const root = await nxProject();
    const { session } = await startSession(root);
    try {
      const response = await fetch(`${new URL(session.url).origin}/guided/setup`);
      expect(response.status).toBe(200);
      const body = await response.json() as { view: { applications: Array<{ name: string; selectable: boolean; devCommand?: string }> }; answers: unknown; writesConfig: boolean; startsScripts: boolean };
      expect(body.view.applications.map(a => [a.name, a.selectable])).toEqual([['invoicing', true], ['procurement', false]]);
      expect(body.view.applications[0].devCommand).toBe('nx run invoicing:dev');
      expect(body.answers).toBeNull();
      expect(body).toMatchObject({ writesConfig: false, startsScripts: false });
      await expect(access(join(root, 'rtl-preview.config.json'))).rejects.toThrow();
    } finally { await session.end(); }
  });

  it('refuses a cross-site read and a POST without the session secret or the page origin', async () => {
    const root = await nxProject();
    const { session, origin, secret } = await startSession(root);
    try {
      expect((await fetch(`${origin}/guided/setup`, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
      const noSecret = await fetch(`${origin}/guided/setup`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(valid) });
      expect(noSecret.status).toBe(403);
      const wrongOrigin = await fetch(`${origin}/guided/setup`, { method: 'POST', headers: { origin: 'http://evil.example', 'x-rtl-session': secret ?? '', 'content-type': 'application/json' }, body: JSON.stringify(valid) });
      expect(wrongOrigin.status).toBe(403);
    } finally { await session.end(); }
  });

  it('reports invalid answers with reasons and keeps none', async () => {
    const root = await nxProject();
    const { session, origin, secret } = await startSession(root);
    try {
      const response = await fetch(`${origin}/guided/setup`, { method: 'POST', headers: { origin, 'x-rtl-session': secret ?? '', 'content-type': 'application/json' }, body: JSON.stringify({ ...valid, application: 'procurement' }) });
      expect(response.status).toBe(422);
      const body = await response.json() as { errors: string[] };
      expect(body.errors.join(' ')).toContain('Add one');
      const after = await (await fetch(`${origin}/guided/setup`)).json() as { answers: unknown };
      expect(after.answers).toBeNull();
    } finally { await session.end(); }
  });

  it('stores valid answers in memory for the session only and writes no project file', async () => {
    const root = await nxProject();
    const { session, origin, secret } = await startSession(root);
    try {
      const response = await fetch(`${origin}/guided/setup`, { method: 'POST', headers: { origin, 'x-rtl-session': secret ?? '', 'content-type': 'application/json' }, body: JSON.stringify(valid) });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ answers: valid, writesConfig: false, startsScripts: false });
      const after = await (await fetch(`${origin}/guided/setup`)).json() as { answers: unknown };
      expect(after.answers).toEqual(valid);
      await expect(access(join(root, 'rtl-preview.config.json'))).rejects.toThrow();
    } finally { await session.end(); }
  });

  it('is not served when the session has no guided setup', async () => {
    const root = await nxProject();
    const { session, origin } = await startSession(root, false);
    try {
      expect((await fetch(`${origin}/guided/setup`)).status).toBe(404);
    } finally { await session.end(); }
  });
});
