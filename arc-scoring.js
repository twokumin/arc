function mergeIntervals(intervals, clipStart, clipEnd) {
  const sorted = intervals
    .map(([start, end]) => [Math.max(clipStart, start), Math.min(clipEnd, end)])
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function readInterval(value) {
  const start = Date.parse(value.start ?? value.starts_at);
  const end = Date.parse(value.end ?? value.ends_at);
  return [start, end];
}

export function scoreArc({ records = [], eventWindows = [], start, end, hasGoal = false, goalPenaltyEnabled = true, likes = 0 } = {}) {
  const rangeStart = typeof start === 'number' ? start : Date.parse(start);
  const rangeEnd = typeof end === 'number' ? end : Date.parse(end);
  if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart) {
    return { activityMs: 0, eventMs: 0, activityArc: 0, bonusArc: 0, likeArc: Math.min(5, Math.max(0, Math.floor(Number(likes) || 0))), total: 0, penalized: false };
  }
  const activities = mergeIntervals(
    records.filter((record) => record.effective !== false && record.effective !== 0).map(readInterval),
    rangeStart, rangeEnd,
  );
  const events = mergeIntervals(eventWindows.map(readInterval), rangeStart, rangeEnd);
  let activityMs = 0;
  let eventMs = 0;
  let i = 0;
  let j = 0;
  while (i < activities.length && j < events.length) {
    const [a0, a1] = activities[i];
    const [e0, e1] = events[j];
    const overlap = Math.max(0, Math.min(a1, e1) - Math.max(a0, e0));
    if (overlap) eventMs += overlap;
    if (a1 <= e1) i++;
    if (e1 <= a1) j++;
  }
  activityMs = activities.reduce((sum, [a, b]) => sum + b - a, 0);
  const penalized = goalPenaltyEnabled && !hasGoal;
  const weightedMsTimesFive = activityMs * 5 + eventMs;
  const activityArc = Math.floor(weightedMsTimesFive * (penalized ? 9 : 10) / 15000000);
  const likeArc = Math.min(5, Math.max(0, Math.floor(Number(likes) || 0)));
  return {
    activityMs, eventMs, activityArc, bonusArc: Math.floor(eventMs * (penalized ? 9 : 10) / 15000000),
    likeArc, total: activityArc + likeArc, penalized,
  };
}
