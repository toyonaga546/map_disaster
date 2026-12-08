import { recentVotes, MIN_RECENT_VOTES, hasSituationDisagreement } from './vote-policy.js';
import { assessPhotoLocation, photoTime } from './photo-evidence.js';

// AIによる生成・加工が疑われるか。C2PAのAI生成・AI編集の記録か、投稿者によるSynthID検出の報告で判定する。
export function aiInvolvementSuspected(post) {
  const provenance = post?.provenance?.status;
  return provenance === 'ai_generated' || provenance === 'ai_edited' ||
    post?.synthid_review?.result === 'detected';
}

export function verificationSummary(post) {
  const sources=new Map();
  const add=(list,source,text)=>{list.push(text);sources.set(text,source);};
  const finish=result=>({...result,findings:result.notes.map(text=>({text,source:sources.get(text)||'system'}))});
  const notes = [];
  const warnings = [];
  const provenance = post.provenance?.status;
  const location = assessPhotoLocation(post);
  const gps = location.status === 'unknown' && post.gps?.status === 'attention' ? 'attention' : location.status;
  const comparison = post.ai;
  if (provenance === 'ai_generated') add(warnings,'system','AIで作られた記録が見つかりました。');
  if (provenance === 'ai_edited') add(warnings,'system','AIによる加工や、AIで作った素材の使用記録が見つかりました。');
  if (comparison?.status === 'complete' && comparison.result === 'inconsistent') {
    add(warnings,'system','写真の建物や道路が、投稿場所の周辺画像と一致しない可能性があります。');
  }
  if (gps === 'attention') add(warnings,'system','投稿時の位置情報と、指定された場所の整合性に注意が必要です。');
  // サーバー（src/server.js）が保存するEXIF警告の文言で判定する。既存の投稿にも適用するため。
  const exifWarnings = Array.isArray(post.metadata?.warnings) ? post.metadata.warnings : [];
  if (exifWarnings.some(warning => warning.includes('写真の位置情報と投稿場所が1km以上離れています'))) {
    add(warnings,'system','写真に記録された撮影場所が、投稿場所から1km以上離れています。');
  }
  const time = photoTime(post);
  const future = time.status === 'future' || exifWarnings.some(warning => warning.includes('撮影日時が投稿日時より未来です'));
  const timeLabel = future ? '時刻に問題あり' : time.status === 'known' && time.timezone_verified
    ? ({consistent:'時刻に問題なし',attention:'時刻に問題あり'}[location.status] || '時刻は不明') : '時刻は不明';
  if (timeLabel === '時刻に問題あり') add(warnings,'system',timeLabel);
  if (provenance === 'invalid') add(warnings,'system','画像に付いた記録と画像の整合性を確認できませんでした。');
  if (post.synthid_review?.result === 'detected') {
    add(warnings,'author','投稿者は、公式ツールでAIの電子透かしを検出したと報告しています。');
  }

  const recent = recentVotes(post.photo_votes);
  const genuine = recent.genuine, fake = recent.false, total = recent.total;
  const falseThreshold = hasSituationDisagreement(post.photo_votes);
  const mixed = falseThreshold && genuine * 4 >= total;
  if (total) {
    const percent = (fake * 100 / total).toLocaleString('ja-JP',{maximumFractionDigits:2});
    add(notes,'community','直近24時間の回答の' + percent + '％が「現在の状況と異なる」です。（' + total + '票中' + fake + '票）');
    if (total < MIN_RECENT_VOTES) add(notes,'community','回答が少ないため参考情報です。');
    add(notes,'community','この回答は現在の状況についての情報です。写真が撮影時点で本物だったかを判定するものではありません。');
  } else add(notes,'community','直近24時間の回答はまだありません。');
  if (recent.historical || recent.undated) add(notes,'community','古い回答や日時不明の過去票は、現在の集計から除外しています。');

  const locationMatch = comparison?.status === 'complete' && comparison.result === 'consistent';
  if (locationMatch) add(notes,'system','写真の建物や道路が、投稿場所の周辺画像と一致する可能性があります。');
  if (timeLabel !== '時刻に問題あり') add(notes,'system',timeLabel);
  if (['not_present','untrusted','unavailable'].includes(provenance) || !provenance) {
    add(notes,'system','AIで作られたかどうかは、画像の記録から確認できませんでした。');
  }
  if (post.synthid_review?.result === 'not_detected') {
    add(notes,'author','投稿者は、公式ツールで電子透かしが検出されなかったと報告しています。');
  }
  if (post.synthid_review?.result === 'inconclusive') {
    add(notes,'author','投稿者による電子透かしの確認では、判断できなかったとの報告があります。');
  }

  if (warnings.length) return finish({tone:'attention',title:'確認が必要な点が見つかりました',notes:[...warnings,...notes]});
  if (mixed) return finish({tone:'attention',title:'現地での判断が分かれています',notes});
  if (falseThreshold) return finish({tone:'attention',title:'現在は写真と状況が変わっている可能性があります',notes});
  if (locationMatch) return finish({tone:'evidence',title:'周辺画像と場所が一致する手がかりがあります',notes});
  if (comparison?.status === 'pending') return finish({tone:'neutral',title:'画像と投稿場所を確認しています',notes});
  if (provenance === 'unavailable' || comparison?.status === 'unavailable') {
    return finish({tone:'neutral',title:'一部の確認ができませんでした',notes});
  }
  return finish({tone:'neutral',title:'判断材料がまだ十分ではありません',notes});
}
