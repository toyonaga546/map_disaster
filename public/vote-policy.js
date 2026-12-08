export const VOTE_WINDOW_HOURS = 24;
export const MIN_RECENT_VOTES = 5;

export function recentVotes(votes = {}, now = Date.now()) {
  const recent = {genuine:0,false:0,verified_genuine:0,verified_false:0,total:0,latest_at:null,historical:0,undated:0};
  let dated = 0;
  for (const entry of votes.activity || []) {
    const time = Date.parse(entry.at);
    if (!Number.isFinite(time)) continue;
    const count = entry.genuine + entry.false;
    dated += count;
    if (time > now || time <= now - VOTE_WINDOW_HOURS * 3600000) {
      recent.historical += count;
      continue;
    }
    for (const key of ['genuine','false','verified_genuine','verified_false']) recent[key] += entry[key] || 0;
    if (!recent.latest_at || entry.at > recent.latest_at) recent.latest_at = entry.at;
  }
  recent.total = recent.genuine + recent.false;
  recent.undated = Math.max(0,(votes.genuine || 0) + (votes.false || 0) - dated);
  return recent;
}

export function hasSituationDisagreement(votes, now = Date.now()) {
  const recent = recentVotes(votes, now);
  return recent.total >= MIN_RECENT_VOTES && recent.false * 4 >= recent.total;
}
