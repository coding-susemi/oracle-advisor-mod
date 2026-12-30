import { familyOf, readDriver } from './seams.mjs';
import { mapMaybe, readBranch } from './session-branch.mjs';

const drivers = new Map();
let revision = 0;

function sessionIdOf(ctx) {
  try {
    return ctx?.sessionManager?.getSessionId?.();
  } catch {
    return undefined;
  }
}

function snapshotFromContext(ctx, branch) {
  const entry = readDriver(branch);
  const model = ctx?.model ?? {};
  const modelId = typeof model.id === 'string' ? model.id : '';
  const modelProvider = typeof model.provider === 'string' ? model.provider : '';
  return { agentId: entry?.agentId ?? null, modelProvider, modelId, family: familyOf(modelId) };
}

export function registerDriver(pi, runtime) {
  pi.on('before_agent_start', async (event, ctx) => {
    if (event?.preview === true) return;
    if (runtime?.getSessionStatus?.() !== 'lead') return;
    const id = sessionIdOf(ctx);
    if (id === undefined) return;
    // Invalidate the prior identity even if this read fails or shutdown reuses the id.
    const turn = ++revision;
    const generation = runtime.generation;
    drivers.set(id, { turn, snapshot: null });
    try {
      await mapMaybe(readBranch(ctx.sessionManager), branch => {
        if (drivers.get(id)?.turn !== turn || runtime.generation !== generation ||
            runtime.getSessionStatus() !== 'lead' || sessionIdOf(ctx) !== id) return;
        drivers.set(id, { turn, snapshot: snapshotFromContext(ctx, branch) });
      });
    } catch (error) {
      if (error?.code !== 'branch_unavailable') throw error;
    }
  });
  pi.on('session_shutdown', (_event, ctx) => {
    const id = sessionIdOf(ctx);
    if (id !== undefined) drivers.delete(id);
  });
}

export function getDriver(ctx) {
  const id = sessionIdOf(ctx);
  if (id === undefined) return null;
  return drivers.get(id)?.snapshot ?? null;
}
