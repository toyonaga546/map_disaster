import { photoTime } from './photo-evidence.js';

const hours = { flood:24, fire:6, utility:24, road:72, landslide:168, building:168 };
export function postLifecycle(post, now = Date.now()) {
  const time = photoTime(post);
  const confirmedAt = post.last_confirmed_at || (time.status === 'known' ? time.taken_at : post.created_at);
  const duration = hours[post.hazard?.category] || 24;
  const expiresAt = Date.parse(confirmedAt) + duration * 3600000;
  const status = post.resolved_at || post.report_kind === 'resolution' ? 'resolved' : now >= expiresAt || !Number.isFinite(expiresAt) ? 'expired' : 'active';
  return { status, expires_at:Number.isFinite(expiresAt) ? new Date(expiresAt).toISOString() : null,
    confirmed_at:confirmedAt, hours:duration };
}

export function lifecycleLabel(post,now=Date.now()) {
 if(post.report_kind==='resolution') return '解消の確認報告（投稿者の報告）';
 // 地図の「現在の投稿」に表示中か、期間経過・解消済みかをわかりやすく表す
 return {active:'現在の投稿に表示中',expired:'期限切れ・現在の状況は未確認',resolved:'解消の確認報告あり'}[postLifecycle(post,now).status];
}
