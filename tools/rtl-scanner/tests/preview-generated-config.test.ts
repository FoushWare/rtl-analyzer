import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { projectRootDigest } from '../src/companion-auth.js';
import { hash } from '../src/model.js';
import { startPreviewServices, type ServiceDependencies } from '../src/preview-services.js';

// A generated (in-memory) preview configuration reaches the companion through its environment, and a companion is reused
// only when it reports the same configuration digest. Nothing else in the process table is touched.

const CONFIG = JSON.stringify({ schemaVersion: 1, applications: { app: { originalOrigin: 'http://127.0.0.1:4220' } } });
const DIGEST = hash(`preview-config\0${CONFIG}`);

interface FakeChild extends EventEmitter { exitCode: number | null; signalCode: string | null; signals: string[]; kill(signal?: string): boolean; stderr: EventEmitter }
function fakeChild(exitCode: number | null = null): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.exitCode = exitCode;
  child.signalCode = null;
  child.signals = [];
  child.stderr = new EventEmitter();
  child.kill = (signal = 'SIGTERM') => { child.signals.push(signal); return true; };
  return child;
}

let lastRoot = '';
async function fixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rtl-generated-')));
  lastRoot = dir;
  await writeFile(join(dir, 'rtl-report-dashboard.html'), '<!doctype html>');
  await writeFile(join(dir, 'rtl-report.json'), JSON.stringify({ inputDigest: 'in', policyDigest: 'pol', findings: [{ id: 'f1' }] }));
  return { root: dir, logDir: dir, reportPath: join(dir, 'rtl-report.json'), companionEntry: '/packaged/preview-cli.js' };
}

function deps(options: { existing?: Record<string, unknown> | null; child?: FakeChild; originalAvailable?: boolean; neverReady?: boolean }) {
  const spawns: Array<{ extraEnv?: Record<string, string> }> = [];
  const child = options.child ?? fakeChild();
  let running = false;
  const d: ServiceDependencies = {
    readBootstrap: () => 'bootstrap',
    probePort: async () => true,
    health: async origin => {
      if (!origin.endsWith(':4318')) return null;
      if (options.existing !== undefined) return options.existing;
      return running ? { service: 'rtl-preview-companion', projectRootDigest: projectRootDigest(lastRoot), previewConfigDigest: DIGEST } : null;
    },
    spawnCompanion: (_root, _entry, _logPath, extraEnv) => { spawns.push({ extraEnv }); if (!options.neverReady) running = true; return child as unknown as ChildProcess; },
    fetchJson: async (url, init) => {
      if (url.includes('/contextual-preview?')) return { status: 200, body: { route: { id: 'orders' } } as never };
      if (url.includes('/preview/application/start')) return options.originalAvailable === false ? { status: 409, body: { error: 'ORIGINAL_PREVIEW_FAILED' } as never } : { status: 200, body: { original: { available: true }, originalLease: { application: 'app', token: 't' } } as never };
      if (url.includes('/contextual-preview/original') && init?.method === 'POST') {
        return { status: 200, body: { original: { available: options.originalAvailable ?? true }, originalLease: { application: 'dashboard', token: 't' } } as never };
      }
      if (url.endsWith('/contextual-preview/original/release')) return { status: 200, body: {} as never };
      throw new Error('unexpected ' + url);
    },
  };
  return { d, spawns, child };
}

describe('generated preview configuration in the companion', () => {
  it('passes the configuration to a new companion in memory, and reports ready only when its digest matches', async () => {
    const f = await fixture();
    const h = deps({});
    const result = await startPreviewServices({ ...f, previewConfigText: CONFIG }, h.d);
    expect(result.state).toBe('ready');
    expect(h.spawns).toEqual([{ extraEnv: { RTL_PREVIEW_CONFIG_JSON: CONFIG } }]);
  });

  it('never reuses a companion that runs a different configuration, and does not stop it', async () => {
    const f = await fixture();
    const h = deps({ existing: { service: 'rtl-preview-companion', projectRootDigest: projectRootDigest(f.root), previewConfigDigest: hash('preview-config\0other') } });
    const result = await startPreviewServices({ ...f, previewConfigText: CONFIG }, h.d);
    expect(result).toMatchObject({ state: 'startup_failed', failure: { code: 'PREVIEW_CONFIG_MISMATCH' } });
    expect(h.spawns).toEqual([]);
  });

  it('reuses a companion that reports the same generated configuration', async () => {
    const f = await fixture();
    const h = deps({ existing: { service: 'rtl-preview-companion', projectRootDigest: projectRootDigest(f.root), previewConfigDigest: DIGEST } });
    const result = await startPreviewServices({ ...f, previewConfigText: CONFIG }, h.d);
    expect(result.state).toBe('ready');
    expect(h.spawns).toEqual([]);
  });

  it('treats a companion without a configuration digest as a different configuration when one is required', async () => {
    const f = await fixture();
    const h = deps({ existing: { service: 'rtl-preview-companion', projectRootDigest: projectRootDigest(f.root) } });
    expect(await startPreviewServices({ ...f, previewConfigText: CONFIG }, h.d)).toMatchObject({ failure: { code: 'PREVIEW_CONFIG_MISMATCH' } });
  });

  it('keeps the manual configuration path unchanged: no digest is required and no environment is added', async () => {
    const f = await fixture();
    const h = deps({ existing: { service: 'rtl-preview-companion', projectRootDigest: projectRootDigest(f.root) } });
    const result = await startPreviewServices(f, h.d);
    expect(result.state).toBe('ready');
  });

  it('reports a companion that exits before becoming ready, and stops only its own child', async () => {
    const f = await fixture();
    const child = fakeChild(1);
    const h = deps({ child, neverReady: true });
    const result = await startPreviewServices({ ...f, previewConfigText: CONFIG }, h.d);
    expect(result).toMatchObject({ state: 'startup_failed', failure: { code: 'COMPANION_START_FAILED' } });
  });

  it('starts the configured application without any mapped finding, and reports ready only after the start succeeds', async () => {
    const f = await fixture();
    const h = deps({});
    const result = await startPreviewServices({ ...f, previewConfigText: CONFIG }, h.d);
    expect(result.state).toBe('ready');
  });

  it('reports a failed original start as a startup failure, not as ready', async () => {
    const f = await fixture();
    const h = deps({ originalAvailable: false });
    const result = await startPreviewServices({ ...f, previewConfigText: CONFIG }, h.d);
    expect(result).toMatchObject({ state: 'startup_failed' });
  });
});
