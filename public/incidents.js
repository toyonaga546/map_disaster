import { postLifecycle } from './lifecycle.js';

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
  for (const post of [...posts].sort((a,b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))) {
    const category = post.hazard?.status === 'complete' ? post.hazard.category : 'unknown';
    const start = Date.parse(post.created_at);
    const state = postLifecycle(post, now);
    const end = Date.parse(post.resolved_at || state.expires_at);
    let group = groups.find(item => category !== 'unknown' && category !== 'other' &&
      item.category === category && start < item.end &&
      item.posts.every(member => distanceMeters(member, post) <= 200));
    if (!group) {
      group = {id:post.id, category, posts:[], end};
      groups.push(group);
    }
    group.posts.push(post);
    group.end = Math.max(group.end, end);
  }
  return groups.map(group => ({...group,
    active:group.posts.filter(post => postLifecycle(post, now).status === 'active')
  }));
}

export function incidentTimeline(group) {
  return [...group.posts]
    .sort((a,b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id))
    .map(post => ({post, time:post.created_at, label:'投稿', note:post.description, image:post.image_url}));
}

// 一覧表示や検索条件でグループを絞り込み、最新投稿の新しい順へ並べ替える
export function selectIncidentGroups(posts, { query = '', archive = false, now = Date.now() } = {}) {
  const normalized = query.trim().toLowerCase();
  return groupIncidents(posts, now)
    .filter(group => (group.active.length === 0) === archive &&
      (!normalized || group.posts.some(post => post.description.toLowerCase().includes(normalized))))
    .sort((a, b) => {
      const latestA = a.posts[a.posts.length - 1];
      const latestB = b.posts[b.posts.length - 1];
      return latestB.created_at.localeCompare(latestA.created_at) || latestA.id.localeCompare(latestB.id);
    });
}

// 地図描画で対象にする投稿一覧と代表投稿（最新の投稿）を返す
export function groupMapTarget(group, archive = false) {
  const members = archive ? group.posts : group.active;
  const representative = members[members.length - 1] || null;
  return { members, representative };
}
