import { COMPANION_PORT, configuredApplications, healthOf, startPreviewServices, type ApplicationOutcome, type CompanionOwnership, type ReleaseOutcome, type ServiceDependencies, type ServiceOptions, type ServiceResult } from './preview-services.js';
import type { PreviewFailure } from './preview-orchestrator.js';
import type { StageReporter } from './preview-stages.js';

// B2/B5: the runtimes of one approved multi-application plan. One companion serves the whole approved configuration;
// each application is started through its own companion call, so each holds its own lease. Stopping one application
// releases only its lease (the companion stops that original only when no lease remains); stopping all releases every
// lease held by this set. Nothing here signals a process: the companion owns originals, and the run owns the companion
// it spawned (stopOwnedCompanionProcess).

/** What the set needs from the caller: the approved configuration and the applications it should run. */
export interface ApplicationSetOptions {
  /** Shared service options (root, report, log directory, companion entry). Per-application fields are set here. */
  readonly base: Omit<ServiceOptions, 'application' | 'previewConfigText' | 'signal' | 'onStage' | 'ownership'>;
  /** The approved multi-application configuration. Its digest is what every companion call is checked against. */
  readonly configText: string;
  /** Applications to run, in plan order. Each must be configured in `configText`, once. */
  readonly applications: readonly string[];
  /** Records a companion this run spawned, so the run can stop it when it ends. Shared across the set's starts. */
  readonly ownership?: CompanionOwnership;
  /** Runs once before any application of an attempt starts (dependency check). A failure stops the attempt before any start. */
  readonly prerequisites?: (onStage?: StageReporter) => Promise<PreviewFailure | undefined>;
}

export interface ApplicationSetDependencies extends ServiceDependencies {
  /** Starts one application. Defaults to the companion start (startPreviewServices). Injected by tests. */
  readonly start?: (options: ServiceOptions, deps: ServiceDependencies) => Promise<ServiceResult>;
}

type EntryState = ApplicationOutcome['state'];

interface Entry {
  state: EntryState;
  failure?: PreviewFailure;
  release?: () => Promise<ReleaseOutcome>;
  companion?: { readonly origin: string; readonly bootstrap: string };
}

export class ApplicationRuntimeSet {
  private readonly entries = new Map<string, Entry>();
  // Incremented by stopAll. A start that lands after a stop releases its own lease instead of recording it.
  private generation = 0;

  constructor(private readonly options: ApplicationSetOptions, private readonly deps: ApplicationSetDependencies = {}) {
    if (options.applications.length === 0) throw new Error('APPLICATION_SET_EMPTY');
    if (new Set(options.applications).size !== options.applications.length) throw new Error('APPLICATION_DUPLICATE');
    const configured = configuredApplications(options.configText);
    for (const application of options.applications) {
      if (!configured.includes(application)) throw new Error(`APPLICATION_NOT_CONFIGURED:${application}`);
      this.entries.set(application, { state: 'pending' });
    }
  }

  /** Every application of the set with its state, in plan order. A failed entry carries its classified failure. */
  statuses(): ApplicationOutcome[] {
    return [...this.entries].map(([application, entry]) => ({ application, state: entry.state, ...(entry.failure ? { failure: entry.failure } : {}) }));
  }

  /**
   * Starts every application that is not running. Ready applications are left alone, so a retry restarts only the ones
   * that failed or were stopped. The first start runs alone, because it starts or verifies the companion; the rest run
   * concurrently once the companion answers. Resolves with the aggregated result of the whole set.
   */
  async startMissing(signal: AbortSignal, onStage?: StageReporter, only?: string): Promise<ServiceResult> {
    // `only` limits the attempt to one application (per-application Retry); the others are left exactly as they are.
    const targets = [...this.entries].filter(([application, entry]) => (only === undefined || application === only) && entry.state !== 'ready' && entry.state !== 'starting').map(([application]) => application);
    if (targets.length > 0 && this.options.prerequisites) {
      const refused = await this.options.prerequisites(onStage);
      if (refused) {
        for (const application of targets) this.entries.get(application)!.failure = refused;
        for (const application of targets) this.entries.get(application)!.state = 'failed';
        return this.aggregate();
      }
    }
    if (targets.length > 0) {
      const generation = this.generation;
      const health = this.deps.health ?? healthOf;
      const companionAnswers = async () => (await health(`http://127.0.0.1:${COMPANION_PORT}`)) !== null;
      if (await companionAnswers()) {
        // The companion is up: every application starts at once, each through its own companion call.
        await Promise.all(targets.map((application, index) => this.startOne(application, signal, generation, index === 0 ? onStage : undefined)));
      } else {
        // No companion yet: the first start spawns or verifies it. Only then can the rest start concurrently.
        const [first, ...rest] = targets;
        await this.startOne(first, signal, generation, onStage);
        if (rest.length > 0 && await companionAnswers()) await Promise.all(rest.map(application => this.startOne(application, signal, generation)));
        else for (const application of rest) await this.startOne(application, signal, generation);
      }
    }
    return this.aggregate();
  }

  /** Releases one application's lease. Other applications keep running. Stopping a not-running application only marks it. */
  async stopOne(application: string): Promise<ReleaseOutcome> {
    const entry = this.entries.get(application);
    if (!entry) throw new Error('APPLICATION_NOT_IN_SET');
    if (entry.state === 'starting') throw new Error('APPLICATION_STARTING');
    const release = entry.release;
    entry.release = undefined;
    entry.companion = undefined;
    entry.state = 'stopped';
    entry.failure = undefined;
    return release ? release() : 'not-held';
  }

  /** Releases every lease this set holds and cancels starts still in flight. Safe to call repeatedly. */
  async stopAll(): Promise<ReleaseOutcome> {
    this.generation += 1;
    let outcome: ReleaseOutcome = 'not-held';
    for (const entry of this.entries.values()) {
      if (entry.state === 'starting') continue;
      const release = entry.release;
      entry.release = undefined;
      entry.companion = undefined;
      entry.state = 'stopped';
      entry.failure = undefined;
      if (!release) continue;
      const released = await release();
      if (released === 'release-failed') outcome = 'release-failed';
      else if (outcome !== 'release-failed') outcome = 'released';
    }
    return outcome;
  }

  private async startOne(application: string, signal: AbortSignal, generation: number, onStage?: StageReporter): Promise<void> {
    // An attempt stopped after it began starts nothing further; its applications were already marked stopped.
    if (signal.aborted || generation !== this.generation) return;
    const entry = this.entries.get(application);
    if (!entry) return;
    entry.state = 'starting';
    entry.failure = undefined;
    const start = this.deps.start ?? startPreviewServices;
    const result = await start({ ...this.options.base, application, previewConfigText: this.options.configText, ownership: this.options.ownership, signal, onStage }, this.deps);
    if (generation !== this.generation) {
      // Stopped while this start was in flight: release what it acquired and record nothing.
      if (result.state === 'ready') await result.stop();
      entry.state = 'stopped';
      return;
    }
    if (result.state === 'ready') {
      entry.state = 'ready';
      entry.release = result.stop;
      entry.companion = result.companion;
      return;
    }
    entry.state = 'failed';
    entry.failure = { ...result.failure, message: `${application}: ${result.failure.message}` };
  }

  /** The set's result: ready only when every application is ready; otherwise the first failure, with ready ones held. */
  private aggregate(): ServiceResult {
    const applications = this.statuses();
    const entries = [...this.entries.values()];
    const stop = () => this.stopAll();
    if (entries.every(entry => entry.state === 'ready')) {
      const companion = entries.find(entry => entry.companion)?.companion;
      return { state: 'ready', stop, applications, ...(companion ? { companion } : {}) };
    }
    const failed = entries.find(entry => entry.failure)?.failure;
    const failure: PreviewFailure = failed ?? { code: 'APPLICATION_NOT_RUNNING', message: 'One or more applications of this preview are not running.' };
    // Applications that are ready keep their companion, so the page can still reach them while the others are retried.
    const companion = entries.find(entry => entry.state === 'ready' && entry.companion)?.companion;
    return { state: 'startup_failed', failure, stop, applications, ...(companion ? { companion } : {}) };
  }
}
