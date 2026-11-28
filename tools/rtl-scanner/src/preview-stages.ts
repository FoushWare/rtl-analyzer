// A3 (v0.8.0): startup stages. Each stage reports its real result. Nothing is marked done before the step that proves it,
// and no percentage is shown. A failed stage keeps its diagnostic, and the stage list is the basis for recovery text.

export const STAGE_IDS = ['prerequisites', 'companion', 'original', 'ready'] as const;
export type StageId = typeof STAGE_IDS[number];
export type StageState = 'running' | 'done' | 'failed';

export const STAGE_LABELS: Record<StageId, string> = {
  prerequisites: 'Checking prerequisites',
  companion: 'Starting companion',
  original: 'Starting original application and checking route and selector',
  ready: 'Live preview ready',
};

export interface StageSnapshot {
  readonly id: StageId;
  readonly label: string;
  readonly state: StageState;
  readonly detail?: string;
}

/** Called by the startup code for every real transition. */
export type StageReporter = (id: StageId, state: StageState, detail?: string) => void;

/** Keeps the latest state of each stage, in order. A stage that has not started is simply absent. */
export class StageLog {
  private readonly entries = new Map<StageId, StageSnapshot>();

  readonly report: StageReporter = (id, state, detail) => {
    this.entries.set(id, { id, label: STAGE_LABELS[id], state, ...(detail ? { detail } : {}) });
  };

  reset(): void { this.entries.clear(); }

  snapshot(): StageSnapshot[] {
    return STAGE_IDS.filter(id => this.entries.has(id)).map(id => this.entries.get(id)!);
  }

  /** The stage that failed, if any. */
  failed(): StageSnapshot | undefined {
    return this.snapshot().find(stage => stage.state === 'failed');
  }
}

/** One line for the status bar while starting, for example "Checking prerequisites ✓ · Starting companion…". */
export function stageSummary(stages: readonly StageSnapshot[]): string {
  return stages.map(stage => {
    if (stage.state === 'done') return `${stage.label} ✓`;
    if (stage.state === 'failed') return `${stage.label} ✗`;
    return `${stage.label}…`;
  }).join(' · ');
}
