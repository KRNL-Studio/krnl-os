import type { Check, Target } from "./check.ts";

const SIX_HOURS = 6 * 60 * 60 * 1000;
const MAX_INCIDENTS = 10;

export type Incident = { startedAt: number; resolvedAt: number | null; reason: string };
export type TargetState = {
  latest: Check;
  firstFailureAt: number | null;
  lastOutageNoticeAt: number | null;
  incidents: Incident[];
};

export function recordCheck(
  target: Target,
  previous: TargetState | undefined,
  latest: Check,
  now: number,
): { state: TargetState; notice?: string } {
  const state = {
    ...previous,
    latest,
    firstFailureAt: previous?.firstFailureAt ?? null,
    lastOutageNoticeAt: previous?.lastOutageNoticeAt ?? null,
    incidents: previous?.incidents ?? [],
  };
  const [incident, ...older] = state.incidents;
  const outage = incident?.resolvedAt === null;

  if (latest.error === null) {
    state.firstFailureAt = null;
    state.lastOutageNoticeAt = null;
    if (outage) {
      state.incidents = [{ ...incident, resolvedAt: now }, ...older];
      return { state, notice: `${target.name} recovered.` };
    }
    return { state };
  }

  if (state.firstFailureAt === null) {
    state.firstFailureAt = now;
    return { state };
  }
  if (!outage) {
    state.incidents = [
      { startedAt: state.firstFailureAt, resolvedAt: null, reason: latest.error },
      ...state.incidents.slice(0, MAX_INCIDENTS - 1),
    ];
    state.lastOutageNoticeAt = now;
    return { state, notice: `${target.name} is down. ${latest.error}.` };
  }
  if (state.lastOutageNoticeAt !== null && now - state.lastOutageNoticeAt >= SIX_HOURS) {
    state.lastOutageNoticeAt = now;
    return { state, notice: `${target.name} is still down. ${latest.error}.` };
  }
  return { state };
}

export function currentStatus(state?: TargetState) {
  if (!state) return "pending";
  if (state.incidents[0]?.resolvedAt === null) return "outage";
  return state.latest.error === null ? "operational" : "investigating";
}
