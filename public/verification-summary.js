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
  const polarities=new Map();
  const add=(list,source,text,polarity='neutral')=>{
    list.push(text);
    sources.set(text,source);
    polarities.set(text,polarity);
  };
  const finish=result=>{
    const findings=result.notes.map(text=>({text,source:sources.get(text)||'system',polarity:polarities.get(text)||'neutral'}));
    const groups={
      negative:findings.filter(item=>item.polarity==='negative'),
      positive:findings.filter(item=>item.polarity==='positive'),
      neutral:findings.filter(item=>item.polarity==='neutral')
    };
    return {...result,findings,groups};
  };
  const notes = [];
  const warnings = [];
  const provenance = post.provenance?.status;
  const location = assessPhotoLocation(post);
  const gps = location.status === 'unknown' && post.gps?.status === 'attention' ? 'attention' : location.status;
  const comparison = post.ai;
  let strongWarning = false;
  if (provenance === 'ai_generated') { add(warnings,'system','AIで作られた記録が見つかりました。','negative'); strongWarning=true; }
  if (provenance === 'ai_edited') { add(warnings,'system','AIによる加工や、AIで作った素材の使用記録が見つかりました。','negative'); strongWarning=true; }
  if (comparison?.status === 'complete' && comparison.result === 'inconsistent') {
    add(warnings,'system','写真の建物や道路が、投稿場所の周辺画像と一致しない可能性があります。','negative');
    strongWarning=true;
  }
  if (gps === 'attention') add(warnings,'system','投稿時の位置情報と、指定された場所の整合性に注意が必要です。','negative');
  // サーバー（src/server.js）が保存するEXIF警告の文言で判定する。既存の投稿にも適用するため。
  const exifWarnings = Array.isArray(post.metadata?.warnings) ? post.metadata.warnings : [];
  if (exifWarnings.some(warning => warning.includes('写真の位置情報と投稿場所が1km以上離れています'))) {
    add(warnings,'system','写真に記録された撮影場所が、投稿場所から1km以上離れています。','negative');
    strongWarning=true;
  }
  const time = photoTime(post);
  const future = time.status === 'future' || exifWarnings.some(warning => warning.includes('撮影日時が投稿日時より未来です'));
  const timeLabel = future ? '時刻に問題あり' : time.status === 'known' && time.timezone_verified
    ? ({consistent:'時刻に問題なし',attention:'時刻に問題あり'}[location.status] || '時刻は不明') : '時刻は不明';
  if (timeLabel === '時刻に問題あり') { add(warnings,'system',timeLabel,'negative'); strongWarning=true; }
  if (provenance === 'invalid') { add(warnings,'system','画像に付いた記録と画像の整合性を確認できませんでした。','negative'); strongWarning=true; }
  if (post.synthid_review?.result === 'detected') {
    add(warnings,'author','投稿者は、公式ツールでAIの電子透かしを検出したと報告しています。','negative');
    strongWarning=true;
  }

  const recent = recentVotes(post.photo_votes);
  const genuine = recent.genuine, fake = recent.false, total = recent.total;
  const falseThreshold = hasSituationDisagreement(post.photo_votes);
  const mixed = falseThreshold && genuine * 4 >= total;
  if (falseThreshold && !mixed) strongWarning=true;
  if (total) {
    const percent = (fake * 100 / total).toLocaleString('ja-JP',{maximumFractionDigits:2});
    const votePolarity = falseThreshold ? 'negative' : total >= MIN_RECENT_VOTES ? 'positive' : 'neutral';
    add(notes,'community','直近24時間の回答の' + percent + '％が「現在の状況と異なる」です。（' + total + '票中' + fake + '票）',votePolarity);
    if (total < MIN_RECENT_VOTES) add(notes,'community','回答が少ないため参考情報です。','neutral');
    add(notes,'community','この回答は現在の状況についての情報です。写真が撮影時点で本物だったかを判定するものではありません。','neutral');
  } else add(notes,'community','直近24時間の回答はまだありません。','neutral');
  if (recent.historical || recent.undated) add(notes,'community','古い回答や日時不明の過去票は、現在の集計から除外しています。','neutral');

  const locationMatch = comparison?.status === 'complete' && comparison.result === 'consistent';
  if (locationMatch) add(notes,'system','写真の建物や道路が、投稿場所の周辺画像と一致する可能性があります。','positive');
  if (timeLabel === '時刻に問題なし') {
    add(notes,'system',timeLabel,'positive');
  } else if (timeLabel !== '時刻に問題あり') {
    add(notes,'system',timeLabel,'neutral');
    if (gps === 'consistent') add(notes,'system','投稿時の現在地が、指定された場所の近くで確認されました。','positive');
  }
  if (provenance === 'verified') {
    add(notes,'system','署名付きの来歴にAI生成・編集の記録はありませんでした。','positive');
  } else if (['not_present','untrusted','unavailable'].includes(provenance) || !provenance) {
    add(notes,'system','AIで作られたかどうかは、画像の記録から確認できませんでした。','neutral');
  }
  if (post.synthid_review?.result === 'not_detected') {
    add(notes,'author','投稿者は、公式ツールで電子透かしが検出されなかったと報告しています。','neutral');
  }
  if (post.synthid_review?.result === 'inconclusive') {
    add(notes,'author','投稿者による電子透かしの確認では、判断できなかったとの報告があります。','neutral');
  }

  const positiveCount = [...polarities.values()].filter(value => value === 'positive').length;
  const verdict = strongWarning
    ? { level:'danger', label:'要注意', description:'矛盾やAI関与・多数の相違報告が見つかっています。他の情報と必ず見比べてください。' }
    : (warnings.length || mixed)
      ? { level:'caution', label:'一部注意', description:'一部の情報にズレや意見の分かれがあります。詳細と写真を確認してください。' }
      : (locationMatch || positiveCount >= 2)
        ? { level:'good', label:'手がかりあり', description:'確認できた位置・時刻・周辺画像などの手がかりに矛盾は見当たりません（真偽を保証するものではありません）。' }
        : comparison?.status === 'pending'
          ? { level:'neutral', label:'確認中', description:'周辺画像との比較を進めています。しばらくしてから更新してください。' }
          : { level:'neutral', label:'判断材料不足', description:'確認できた材料がまだ十分ではありません。投稿写真と周辺情報をあわせて判断してください。' };

  if (warnings.length) return finish({tone:'attention',verdict,title:'確認が必要な点が見つかりました',notes:[...warnings,...notes]});
  if (mixed) return finish({tone:'attention',verdict,title:'現地での判断が分かれています',notes});
  if (falseThreshold) return finish({tone:'attention',verdict,title:'現在は写真と状況が変わっている可能性があります',notes});
  if (locationMatch) return finish({tone:'evidence',verdict,title:'周辺画像と場所が一致する手がかりがあります',notes});
  if (comparison?.status === 'pending') return finish({tone:'neutral',verdict,title:'画像と投稿場所を確認しています',notes});
  if (provenance === 'unavailable' || comparison?.status === 'unavailable') {
    return finish({tone:'neutral',verdict,title:'一部の確認ができませんでした',notes});
  }
  return finish({tone:'neutral',verdict,title:'判断材料がまだ十分ではありません',notes});
}

// 「詳しい確認結果」の各項目を、確認できた（positive）・不明（neutral）・デマの可能性が高い（negative）に振り分ける。
// 判定基準は上の verificationSummary と揃える。被災状況のAI推定とストリートビューは真偽の手がかりではないため不明に入れる。
export function verificationDetailPolarities(post) {
  const provenance = post?.provenance?.status;
  const location = assessPhotoLocation(post || {});
  const time = photoTime(post || {});
  const exifWarnings = Array.isArray(post?.metadata?.warnings) ? post.metadata.warnings : [];
  const exifFuture = exifWarnings.some(warning => warning.includes('撮影日時が投稿日時より未来です'));
  const exifFar = exifWarnings.some(warning => warning.includes('写真の位置情報と投稿場所が1km以上離れています'));
  const gpsAttention = location.status === 'unknown' && post?.gps?.status === 'attention';
  const comparison = post?.ai;
  return {
    hazard:'neutral',
    provenance: ['ai_generated','ai_edited','invalid'].includes(provenance) ? 'negative' : provenance === 'verified' ? 'positive' : 'neutral',
    synthid: post?.synthid_review?.result === 'detected' ? 'negative' : 'neutral',
    location: location.status === 'attention' || gpsAttention || time.status === 'future' || exifFuture ? 'negative'
      : location.status === 'consistent' ? 'positive' : 'neutral',
    ai: comparison?.status !== 'complete' ? 'neutral'
      : comparison.result === 'consistent' ? 'positive' : comparison.result === 'inconsistent' ? 'negative' : 'neutral',
    streetview:'neutral',
    metadata: exifFuture || exifFar ? 'negative' : 'neutral'
  };
}
