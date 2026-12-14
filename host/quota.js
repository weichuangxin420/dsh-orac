// agy usage --json reports remaining fractions, grouped by the models that
// share a budget. Keep only display data, never the raw CLI response.
export function antigravityLimits(response, now = Date.now()) {
  const groups = response?.command?.data?.groups;
  if (response?.status !== 'SUCCESS' || response.command?.name !== 'usage' || !Array.isArray(groups)) return [];
  const limits = [];
  for (const group of groups) {
    if (typeof group?.name !== 'string' || !group.name.trim() || !Array.isArray(group.buckets)) continue;
    const entry = { name: group.name.trim().slice(0, 80) };
    for (const bucket of group.buckets) {
      const key = bucket?.window === '5h' ? 'primary' : bucket?.window === 'weekly' ? 'secondary' : null;
      const remaining = bucket?.remaining_fraction;
      if (!key || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const resetsAt = bucket.reset_time ? Date.parse(bucket.reset_time) : null;
      if (resetsAt !== null && (!Number.isFinite(resetsAt) || resetsAt <= now)) continue;
      entry[key] = { remainingPercent: Math.round(remaining * 100), resetsAt };
    }
    if (entry.primary || entry.secondary) limits.push(entry);
  }
  return limits;
}

function windowInfo(value, now) {
  if (!Number.isFinite(value?.usedPercent)) return null;
  let resetsAt = Number.isFinite(value.resetsAt) && value.resetsAt > 0 ? value.resetsAt : null;
  if (resetsAt && resetsAt < 1e12) resetsAt *= 1000;
  if (resetsAt && resetsAt <= now) return null;
  return {
    usedPercent: Math.min(100, Math.max(0, value.usedPercent)),
    windowDurationMins: Number.isFinite(value.windowDurationMins) ? value.windowDurationMins : null,
    resetsAt,
  };
}

export function codexLimits(response, now = Date.now()) {
  const raw = response?.rateLimitsByLimitId?.codex ?? response?.rateLimits;
  if (!raw || (raw.limitId && raw.limitId !== 'codex')) return null;
  const primary = windowInfo(raw.primary, now);
  const secondary = windowInfo(raw.secondary, now);
  const credits = raw.credits && {
    unlimited: raw.credits.unlimited === true,
    hasCredits: raw.credits.hasCredits === true,
    balance: typeof raw.credits.balance === 'string' ? raw.credits.balance.slice(0, 40) : null,
  };
  return primary || secondary || credits?.unlimited || credits?.hasCredits
    ? { primary, secondary, credits } : null;
}

// A local app-server is bound to a single DSH session. Never borrow data
// from a remote alias or overwrite a notification with an older RPC reply.
export function localQuota(onChange) {
  const snapshots = new Map();
  let sequence = 0;
  function update(id, response, revision = ++sequence) {
    const current = snapshots.get(id);
    if (current && revision < current.revision) return;
    const rateLimits = codexLimits(response);
    snapshots.delete(id);
    snapshots.set(id, { rateLimits, rateLimitsReadAt: Date.now(), revision });
    if (snapshots.size > 64) snapshots.delete(snapshots.keys().next().value);
    onChange(id);
  }
  function read(id) {
    const snapshot = snapshots.get(id);
    const rateLimits = codexLimits(snapshot);
    return rateLimits ? { rateLimits, rateLimitsReadAt: snapshot.rateLimitsReadAt } : {};
  }
  async function refresh(id, client, signal) {
    const revision = ++sequence;
    const data = await client.request('account/rateLimits/read', {}, 12_000, signal);
    if (!signal.aborted) update(id, data, revision);
    return !!read(id).rateLimits;
  }
  return { refresh, read, update };
}
