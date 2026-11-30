import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Candidate runtime failure paths. The spawner and the signaller are replaced, so no real dev server starts and no
// process other than a fake child can be signalled. Real port checks still run.

const spawnMock = vi.hoisted(() => vi.fn());
const signalMock = vi.hoisted(() => vi.fn());
vi.mock('../src/runtime-process.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/runtime-process.js')>()),
  spawnPreviewRuntime: spawnMock,
  signalOwnedRuntime: signalMock,
}));

const { CANDIDATE_PORTS, createReviewSession, disposeReviewSession, startCandidateRuntime } = await import('../src/review-session.js');

const SOURCE = 'apps/invoicing/src/components/InvoiceTable.tsx';

interface FakeChild extends EventEmitter { exitCode: number | null; signalCode: string | null; pid: number; stderr: EventEmitter; stdout: EventEmitter; kill: () => boolean }

/** A child that writes `stderr` and exits with `code` shortly after it is returned, as a failed dev server does. */
function exitingChild(stderr: string, code = 1): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.exitCode = null; child.signalCode = null; child.pid = 0; child.stderr = new EventEmitter(); child.stdout = new EventEmitter();
  child.kill = () => true;
  setTimeout(() => { child.stderr.emit('data', stderr); child.exitCode = code; child.emit('exit', code, null); }, 5);
  return child;
}

async function project(withDependencies = true): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rtl-candidate-failure-'));
  await mkdir(join(root, 'apps/invoicing/src/components'), { recursive: true });
  await mkdir(join(root, 'libs/shared/src'), { recursive: true });
  await writeFile(join(root, 'libs/shared/project.json'), JSON.stringify({ name: 'shared', root: 'libs/shared', sourceRoot: 'libs/shared/src', targets: {} }));
  await writeFile(join(root, 'apps/invoicing/project.json'), JSON.stringify({ name: 'invoicing', root: 'apps/invoicing', sourceRoot: 'apps/invoicing/src', targets: { dev: { executor: 'nx:run-commands', options: { command: 'vite' } } } }));
  // The candidate links to the project's node_modules; a fixture stands in for an installed project.
  if (withDependencies) await mkdir(join(root, 'node_modules'), { recursive: true });
  await writeFile(join(root, SOURCE), 'export const Table = () => <td>{i.id}</td>;\n');
  await writeFile(join(root, 'apps/invoicing/index.html'), '<!doctype html><html lang="en" dir="ltr"><body><div id="root"></div></body></html>\n');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { dev: 'vite' } }));
  return root;
}

afterEach(() => { spawnMock.mockReset(); signalMock.mockReset(); });

describe('candidate runtime failures', () => {
  it('names missing dependencies instead of a raw ENOENT, and starts nothing', async () => {
    const root = await project(false);
    try {
      const session = await createReviewSession(root, SOURCE);
      await expect(startCandidateRuntime(session, 'invoicing')).rejects.toThrow(/^CANDIDATE_DEPENDENCIES_MISSING: node_modules is not installed/);
      expect(spawnMock).not.toHaveBeenCalled();
      await disposeReviewSession(session);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('reports a candidate process that fails to start, with its own error, not a healthy runtime', async () => {
    spawnMock.mockImplementation(async () => exitingChild('Error: Cannot find module vite'));
    const root = await project();
    try {
      const session = await createReviewSession(root, SOURCE);
      const started = await startCandidateRuntime(session, 'invoicing');
      expect(started.runtime?.status).toBe('failed');
      expect(started.runtime?.error).toContain('Cannot find module vite');
      expect(spawnMock).toHaveBeenCalledTimes(1);
      await disposeReviewSession(session);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('retry starts a fresh candidate process after a failed start; the failed one is not reused', async () => {
    spawnMock.mockImplementation(async () => exitingChild('Error: Cannot find module vite'));
    const root = await project();
    try {
      const session = await createReviewSession(root, SOURCE);
      const first = await startCandidateRuntime(session, 'invoicing');
      const second = await startCandidateRuntime(first, 'invoicing');
      expect(second.runtime?.status).toBe('failed');
      expect(spawnMock).toHaveBeenCalledTimes(2);
      await disposeReviewSession(session);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('an occupied port falls back to the next candidate port, and the failure of that attempt is reported', async () => {
    spawnMock
      .mockImplementationOnce(async () => exitingChild('Error: listen EADDRINUSE: address already in use 127.0.0.1:4202'))
      .mockImplementationOnce(async () => exitingChild('Error: boom on the second port'));
    const root = await project();
    try {
      const session = await createReviewSession(root, SOURCE);
      const started = await startCandidateRuntime(session, 'invoicing');
      const ports = spawnMock.mock.calls.map(call => call[3]);
      expect(ports).toHaveLength(2);
      expect(ports[0]).not.toBe(ports[1]);
      expect(started.runtime?.status).toBe('failed');
      expect(started.runtime?.error).toContain('boom on the second port');
      await disposeReviewSession(session);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('a candidate port pool with every port occupied fails with a named error after trying each port once', async () => {
    spawnMock.mockImplementation(async () => exitingChild('Error: listen EADDRINUSE: address already in use'));
    const root = await project();
    try {
      const session = await createReviewSession(root, SOURCE);
      await expect(startCandidateRuntime(session, 'invoicing')).rejects.toThrow('CANDIDATE_PORT_POOL_EXHAUSTED');
      expect(spawnMock).toHaveBeenCalledTimes(CANDIDATE_PORTS.length);
      await disposeReviewSession(session);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('owned-process cleanup: a process that already exited is never signalled, and no unrelated process is touched', async () => {
    spawnMock.mockImplementation(async () => exitingChild('Error: Cannot find module vite'));
    const root = await project();
    try {
      const session = await createReviewSession(root, SOURCE);
      await startCandidateRuntime(session, 'invoicing');
      await disposeReviewSession(session);
      expect(signalMock).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
