import { assessPhotoLocation, photoTime } from './photo-evidence.js';

// AIによる生成・加工が疑われるか。C2PAのAI生成・AI編集の記録か、投稿者によるSynthID検出の報告で判定する。
export function aiInvolvementSuspected(post) {
  const provenance = post?.provenance?.status;
  return provenance === 'ai_generated' || provenance === 'ai_edited' ||
    post?.synthid_review?.result === 'detected';
}

export function verificationSummary(post, now = Date.now()) {
  const checks = [];
  const add = (key, status, message, reason) => {
    const detail = typeof reason === 'string' ? reason.trim() : '';
    checks.push({key,status,message:message + (detail && !message.includes(detail) ? ' 理由：' + detail : '')});
  };
  const provenance = post.provenance;
  const comparison = post.ai;
  const location = assessPhotoLocation(post);
  const gps = location.status === 'unknown' && post.gps?.status === 'attention' ? 'attention' : location.status;
  const exifWarnings = [...new Set((Array.isArray(post.metadata?.warnings) ? post.metadata.warnings : []).filter(value => typeof value === 'string'))];
  const time = photoTime(post);
  const future = time.status === 'future' || exifWarnings.some(warning => warning.includes('撮影日時が投稿日時より未来です'));
  const timeLabel = future ? '時刻に問題あり' : time.status === 'known' && time.timezone_verified
    ? ({consistent:'時刻に問題なし',attention:'時刻に問題あり'}[location.status] || '時刻は不明') : '時刻は不明';
  const pending = started => !Number.isFinite(Date.parse(started)) || now-Date.parse(started)<120000;

  // Each detail panel contributes its own result; no early return may hide a failure.
  switch (provenance?.status) {
    case 'ai_generated': add('c2pa','attention','AIで作られた記録が見つかりました。',provenance.reason); break;
    case 'ai_edited': add('c2pa','attention','AIによる加工や、AIで作った素材の使用記録が見つかりました。',provenance.reason); break;
    case 'invalid': add('c2pa','attention','画像に付いた記録と画像の整合性を確認できませんでした。',provenance.reason); break;
    case 'untrusted': add('c2pa','unknown','C2PA：署名の発行元を確認できず、AIで作られたかどうかは確認できませんでした。',provenance.reason); break;
    case 'unavailable': add('c2pa','unavailable','C2PA：生成元の検証処理を完了できませんでした。',provenance.reason); break;
    case 'verified': add('c2pa','complete','C2PA：署名を検証しました。確認した来歴にAI生成・編集の記録はありません。実写である保証ではありません。',provenance.reason); break;
    case 'not_present': add('c2pa','unknown','AIで作られたかどうかは、画像の記録から確認できませんでした。',provenance.reason); break;
    default: add('c2pa','unknown','C2PA：検証結果が記録されておらず、AIで作られたかどうかは確認できませんでした。');
  }

  switch (comparison?.status) {
    case 'complete':
      if (comparison.result === 'inconsistent') add('image_comparison','attention','写真の建物や道路が、投稿場所の周辺画像と一致しない可能性があります。',comparison.reason);
      else if (comparison.result === 'consistent') add('image_comparison','complete','写真の建物や道路が、投稿場所の周辺画像と一致する可能性があります。',comparison.reason);
      else add('image_comparison','unknown','周辺画像との場所比較（AI）：判断困難です。',comparison.reason);
      break;
    case 'unavailable': add('image_comparison','unavailable','周辺画像との場所比較（AI）：解析できませんでした。',comparison.reason); break;
    case 'pending':
      add('image_comparison',pending(comparison.started_at || post.created_at)?'pending':'unavailable',
        pending(comparison.started_at || post.created_at)?'周辺画像との場所比較（AI）：確認中です。':'周辺画像との場所比較（AI）：待機時間を超過しており、結果を確認できません。');
      break;
    default: add('image_comparison','unknown','周辺画像との場所比較（AI）：検証結果が記録されていません。',comparison?.reason);
  }

  if (gps === 'attention') {
    const reason = post.gps?.motion_anomaly || /不自然な位置移動/.test(post.gps?.reason || '') ? post.gps?.reason
      : Number.isFinite(location.distance) ? '指定地点まで約'+location.distance+'m、参考範囲は約'+location.allowance_meters+'mです。' : post.gps?.reason;
    add('gps','attention','投稿時の位置情報と、指定された場所の整合性に注意が必要です。',reason);
  }
  else if (gps === 'consistent') add('gps','complete','投稿時の位置情報と撮影時刻による移動の評価：参考範囲内です。');
  else if (!post.gps || post.gps.status === 'unknown') add('gps','unknown','投稿時の位置情報：GPS未取得または精度不足のため判定不可です。',post.gps?.reason);
  else add('gps','unknown','位置・移動の評価：撮影時刻や測位情報が不足しており判定不可です。');
  // Keep the requested three-way time verdict short; calculations remain in details.
  add('capture_time',timeLabel==='時刻に問題あり'?'attention':timeLabel==='時刻は不明'?'unknown':'complete',timeLabel);

  const view = post.streetview;
  if (view?.status === 'available' && view.images?.length) add('streetview','complete','ストリートビュー：'+view.images.length+'方向の画像を取得済みです（AI比較への入力対象）。比較の成否は「周辺画像との場所比較」の結果を確認してください。');
  else if (view?.status === 'available' && view.image_url) add('streetview','unknown','ストリートビュー：旧形式の保存画像はありますが、現在のAI比較処理ではこの形式を参照しません。');
  else if (view?.status === 'available') add('streetview','unavailable','ストリートビュー：取得済みの記録はありますが、比較用画像がありません。');
  else if (view) add('streetview','unavailable','ストリートビュー：周辺画像を取得できませんでした。',view.reason);
  else add('streetview','unknown','ストリートビュー：保存画像・取得結果の記録がありません。');

  const hazard = post.hazard;
  const types = {flood:'浸水',landslide:'土砂災害',fire:'火災',road:'道路障害',building:'建物被害',utility:'ライフライン被害',other:'その他の被害',unknown:'種類不明'};
  if (hazard?.status === 'complete') {
    if (aiInvolvementSuspected(post)) add('hazard','unknown','被災状況のAI推定：AI生成・加工の記録または報告があるため、危険度は判断困難です。',hazard.reason);
    else {
      const levels = {high:'危険度：高',caution:'注意',unknown:'判断困難'};
      const level = levels[hazard.level] ? hazard.level : 'unknown';
      add('hazard',level==='unknown'?'unknown':'attention','被災状況のAI推定：'+(types[hazard.category]||'種類不明')+'・'+levels[level]+'（AIの参考推定）。',hazard.reason);
      if (hazard.category === 'unknown' && level !== 'unknown') add('hazard_category','unknown','被災状況のAI推定：被害の種類を特定できませんでした。');
    }
  } else if (hazard?.status === 'pending' && pending(hazard.started_at)) add('hazard','pending','被災状況のAI推定：解析中です。');
  else if (hazard) add('hazard','unavailable','被災状況のAI推定：解析結果を確認できません。',hazard.status==='pending'?'解析の待機時間を超過しています。':hazard.reason);
  else add('hazard','unknown','被災状況のAI推定：解析結果が記録されていません。');

  if (post.metadata?.status === '確認できない') add('metadata','unknown','写真メタデータ：読み取れず、写真に記録された情報を確認できません。',post.metadata.reason);
  else if (!post.metadata) add('metadata','unknown','写真メタデータ：確認結果が記録されていません。');
  else {
    add('metadata','complete','写真メタデータ：'+(post.metadata.status || '一部の記録を確認')+'。');
    if (!String(post.metadata.location || '').startsWith('記録あり')) add('exif_location','unknown','写真メタデータ：撮影位置の記録がないため、投稿地点との比較は判定不可です。');
  }
  for (const [index,warning] of exifWarnings.entries()) {
    if (warning.includes('撮影日時が投稿日時より未来です')) continue; // Already represented by the time verdict.
    if (warning.includes('写真の位置情報と投稿場所が1km以上離れています')) add('exif_distance','attention','写真に記録された撮影場所が、投稿場所から1km以上離れています。');
    else add('exif_warning_'+index,warning.includes('編集ソフト')?'info':'attention','写真メタデータ：'+warning);
  }
  if (post.metadata?.software && !exifWarnings.some(w=>w.includes('編集ソフト'))) add('exif_software','info','写真メタデータ：編集ソフト「'+post.metadata.software+'」の記録があります。悪意ある加工を示すものではありません。');

  const review = post.synthid_review;
  if (review?.result === 'detected') add('synthid','attention','投稿者は、公式ツールでAIの電子透かしを検出したと報告しています。',review.note);
  else if (review?.result === 'not_detected') add('synthid','info','投稿者は、公式ツールで電子透かしが検出されなかったと報告しています。未検出でもAI生成の可能性はあります。',review.note);
  else if (review?.result === 'inconclusive') add('synthid','unknown','投稿者による電子透かしの確認では、判断できなかったとの報告があります。',review.note);
  else add('synthid','unknown','SynthID：投稿者による手動確認の記録がありません。');

  const genuine = post.photo_votes?.genuine || 0, fake = post.photo_votes?.false || 0, total = genuine+fake;
  const falseThreshold = total>0 && fake*4>=total, mixed = falseThreshold && genuine*4>=total;
  const verificationWarning = checks.some(check=>check.status==='attention');
  if (total) {
    const percent = (fake*100/total).toLocaleString('ja-JP',{maximumFractionDigits:2});
    add('votes',falseThreshold?'attention':'info','投票した人の'+percent+'％が「現地の状況と異なる」と判断しています。（'+total+'票中'+fake+'票）');
    const verified = (post.photo_votes.verified_genuine||0)+(post.photo_votes.verified_false||0);
    add('vote_verification','info','位置情報で現地付近を確認した票は'+verified+'票、以前の自己申告の票は'+(total-verified)+'票です。');
    if (mixed) add('vote_disagreement','attention','現地での判断が分かれています。');
  } else add('votes','info','投票はまだありません。');

  const order = {attention:0,unavailable:1,unknown:2,pending:3,info:4,complete:4};
  const notes = checks.map((check,index)=>({...check,index})).sort((a,b)=>order[a.status]-order[b.status]||a.index-b.index).map(check=>check.message);
  const result = (tone,title) => ({tone,title,notes,checks});
  if (verificationWarning) return result('attention','確認が必要な点が見つかりました');
  if (mixed) return result('attention','現地での判断が分かれています');
  if (falseThreshold) return result('attention','現地から「状況と異なる」との声があります');
  if (checks.some(check=>check.status==='unavailable')) return result('neutral','一部の確認ができませんでした');
  if (checks.some(check=>check.status==='pending')) return result('neutral','画像と投稿場所を確認しています');
  if (comparison?.status==='complete' && comparison.result==='consistent') return result('evidence','周辺画像と場所が一致する手がかりがあります');
  return result('neutral','判断材料がまだ十分ではありません');
}
