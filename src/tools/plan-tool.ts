import type { PlanStep, PlanStepStatus, ToolResult } from '../core/types.js';

const VALID_PLAN_STATUSES: ReadonlySet<PlanStepStatus> = new Set([
  'pending',
  'in_progress',
  'completed',
  'blocked',
  'skipped',
]);

function cloneStep(step: PlanStep): PlanStep {
  return step.note !== undefined
    ? { id: step.id, title: step.title, status: step.status, note: step.note }
    : { id: step.id, title: step.title, status: step.status };
}

function validateSteps(
  input: unknown,
): { ok: true; steps: PlanStep[] } | { ok: false; error: string } {
  if (!Array.isArray(input)) {
    return { ok: false, error: 'Plan "steps" must be an array.' };
  }

  const seenIds = new Set<string>();
  const normalized: PlanStep[] = [];

  for (let i = 0; i < input.length; i++) {
    const candidate = input[i];
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      return { ok: false, error: `Plan step at index ${i} must be an object.` };
    }

    const record = candidate as Record<string, unknown>;
    if (typeof record.id !== 'string' || !record.id.trim()) {
      return { ok: false, error: `Plan step at index ${i} requires a non-empty string "id".` };
    }

    if (typeof record.title !== 'string' || !record.title.trim()) {
      return { ok: false, error: `Plan step "${record.id}" requires a non-empty string "title".` };
    }

    if (
      typeof record.status !== 'string' ||
      !VALID_PLAN_STATUSES.has(record.status as PlanStepStatus)
    ) {
      return {
        ok: false,
        error: `Plan step "${record.id}" has invalid status "${String(record.status)}".`,
      };
    }

    if (record.note !== undefined && typeof record.note !== 'string') {
      return { ok: false, error: `Plan step "${record.id}" field "note" must be a string.` };
    }

    if (seenIds.has(record.id)) {
      return { ok: false, error: `Duplicate plan step id "${record.id}".` };
    }
    seenIds.add(record.id);

    normalized.push(
      cloneStep({
        id: record.id,
        title: record.title,
        status: record.status as PlanStepStatus,
        note: record.note,
      }),
    );
  }

  return { ok: true, steps: normalized };
}

/**
 * Manages the agent's explicit multi-step plan with defensive cloning and schema validation.
 */
export class PlanManager {
  private steps: PlanStep[];

  constructor(initial: PlanStep[] = []) {
    const validation = validateSteps(initial);
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    this.steps = validation.steps;
  }

  getSteps(): PlanStep[] {
    return this.steps.map(cloneStep);
  }

  setSteps(steps: PlanStep[]): ToolResult<{ plan: PlanStep[] }> {
    const validation = validateSteps(steps);
    if (!validation.ok) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: validation.error,
      };
    }

    this.steps = validation.steps;
    return {
      ok: true,
      result: { plan: this.getSteps() },
    };
  }

  isComplete(): boolean {
    return (
      this.steps.length > 0 &&
      this.steps.every(
        (step) => step.status === 'completed' || step.status === 'skipped',
      )
    );
  }
}
