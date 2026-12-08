import { postLifecycle } from './lifecycle.js';
import { comparePhotoFreshness, photoTime } from './photo-evidence.js';

export function distanceMeters(a, b) {
  const radians = value => value * Math.PI / 180;
  const latitude = radians(b.latitude - a.latitude);
  const longitude = radians(b.longitude - a.longitude);
  const value = Math.sin(latitude / 2) ** 2 + Math.cos(radians(a.latitude)) *
    Math.cos(radians(b.latitude)) * Math.sin(longitude / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.min(1, Math.sqrt(value)));
}

// Keep each episode within 200 m of every member to avoid joining distant reports through a chain.
export function groupIncidents(posts, now = Date.now()) {
  const groups = [];
  const observedAt = post => photoTime(post).taken_at || post.created_at;
  for (const post of posts.filter(post=>post.report_kind!=='resolution').sort((a,b) => observedAt(a).localeCompare(observedAt(b)) || a.id.localeCompare(b.id))) {
    const category = post.hazard?.status === 'complete' ? post.hazard.category : 'unknown';
    const start = Date.parse(observedAt(post));
    const state = postLifecycle(post, now);
    const end = Date.parse(post.resolved_at || state.expires_at);
    let group = post.incident_group ? groups.find(item=>item.id===post.incident_group) : groups.find(item => !item.manual && category !== 'unknown' && category !== 'other' &&
      item.category === category && start < item.end &&
      item.posts.every(member => distanceMeters(member, post) <= 200));
    if (!group) {
      group = {id:post.incident_group || post.id,manual:!!post.incident_group, category, posts:[], end};
      groups.push(group);
    }
    group.posts.push(post);
    group.end = Math.max(group.end, end);
  }
  return groups.map(group => ({...group,
    resolution_reports:posts.filter(post=>post.report_kind==='resolution' && group.posts.some(member=>member.id===post.related_post_id)),
    active:group.posts.filter(post => postLifecycle(post, now).status === 'active')
  }));
}

export function incidentTimeline(group) {
  return [...group.posts,...(group.resolution_reports || [])]
    .sort(comparePhotoFreshness)
    .map(post => ({post, time:post.created_at, label:post.report_kind==='resolution'?'解消の確認報告（投稿者の報告）':'投稿', note:post.description, image:post.image_url}));
}

// 一覧・地図とも、撮影日時が新しい代表投稿を基準に並べる。
export function selectIncidentGroups(posts, { query = '', archive = false, now = Date.now() } = {}) {
  const normalized = query.trim().toLowerCase();
  return groupIncidents(posts, now)
    .filter(group => (group.active.length === 0) === archive &&
      (!normalized || group.posts.some(post => post.description.toLowerCase().includes(normalized))))
    .sort((a, b) => {
      const latestA = groupMapTarget(a, archive).representative;
      const latestB = groupMapTarget(b, archive).representative;
      return comparePhotoFreshness(latestA, latestB);
    });
}

// 地図と一覧で同じ代表投稿を使う。新規アップロードされた古い写真で置き換えない。
export function groupMapTarget(group, archive = false) {
  const members = archive ? group.posts : group.active;
  const representative = [...members].sort(comparePhotoFreshness)[0] || null;
  return { members, representative };
}
