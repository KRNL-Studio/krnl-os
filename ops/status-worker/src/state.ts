import type { Check, Target } from "./check.ts";

const SIX_HOURS = 6 * 60 * 60 * 1000;
const MAX_INCIDENTS = 10;

export type Incident = { startedAt: number; resolvedAt: number | null; reason: string };
export type TargetState = {
  latest: Check;
  healthyChecks: number;
  firstFailureAt: number | null;
  lastOutageNoticeAt: number | null;
  incidents: Incident[];
};

export type Notice = { kind: "down" | "reminder" | "recovery"; text: string };

export function recordCheck(
  target: Target,
  previous: TargetState | undefined,
  latest: Check,
  now: number,
): { state: TargetState; notice?: Notice } {
  const state = {
    ...previous,
    latest,
    healthyChecks: latest.error === null ? Math.min(3, (previous?.healthyChecks ?? 0) + 1) : 0,
    firstFailureAt: previous?.firstFailureAt ?? null,
    lastOutageNoticeAt: previous?.lastOutageNoticeAt ?? null,
    incidents: previous?.incidents ?? [],
  };
  const [incident, ...older] = state.incidents;
  const outage = incident?.resolvedAt === null;

  if (latest.error === null) {
    state.firstFailureAt = null;
    if (outage && state.healthyChecks === 3) {
      state.lastOutageNoticeAt = null;
      state.incidents = [{ ...incident, resolvedAt: now }, ...older];
      return { state, notice: { kind: "recovery", text: `${target.name} recovered.` } };
    }
    return { state };
  }

  if (state.firstFailureAt === null) {
    state.firstFailureAt = now;
    if (!outage) return { state };
  }
  if (!outage) {
    state.incidents = [
      { startedAt: state.firstFailureAt, resolvedAt: null, reason: latest.error },
      ...state.incidents.slice(0, MAX_INCIDENTS - 1),
    ];
    state.lastOutageNoticeAt = now;
    return { state, notice: { kind: "down", text: `${target.name} is down. ${latest.error}.` } };
  }
  if (state.lastOutageNoticeAt !== null && now - state.lastOutageNoticeAt >= SIX_HOURS) {
    state.lastOutageNoticeAt = now;
    return { state, notice: { kind: "reminder", text: `${target.name} is still down. ${latest.error}.` } };
  }
  return { state };
}

export function currentStatus(state?: TargetState) {
  if (!state) return "pending";
  if (state.incidents[0]?.resolvedAt === null) return "outage";
  return state.latest.error === null ? "operational" : "investigating";
}
