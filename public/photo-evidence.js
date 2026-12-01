// Shared by the API and browser. These are prototype policy values, not proof of travel.
export const PHOTO_POLICY = Object.freeze({ speed_kmh:40, base_meters:300, max_accuracy_meters:1000 });
const timestamp = value => typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
function japaneseCaptureTime(value) {
  const match=typeof value==='string' && value.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  if(!match)return NaN;
  const local=match[1]+'T'+match[2], wall=Date.parse(local+'Z');
  if(!Number.isFinite(wall) || new Date(wall).toISOString().slice(0,19)!==local)return NaN;
  return Date.parse(local+'+09:00');
}

export function photoTime(post) {
  const recorded = timestamp(post.metadata?.taken_at);
  // A camera clock without an offset is evaluated under the app's Japan-time
  // assumption. Keep that assumption explicit rather than calling it verified.
  const assumed = !Number.isFinite(recorded) ? japaneseCaptureTime(post.metadata?.taken_at_local) : NaN;
  const taken = Number.isFinite(recorded) ? recorded : assumed;
  const posted = timestamp(post.created_at);
  if (!Number.isFinite(posted)) return {status:'unknown',reason:'投稿日時を確認できません。'};
  if (!Number.isFinite(taken)) return {status:'unknown',reason:'撮影日時を確認できません。'};
  if (taken > posted) return {status:'future',reason:'撮影日時が投稿日時より未来です。端末時計やタイムゾーンを確認してください。'};
  return {status:'known',taken_at:new Date(taken).toISOString(),timestamp:taken,age_ms:posted-taken,
    timezone_verified:post.metadata?.taken_at_timezone === 'offset',timezone_assumed:Number.isFinite(assumed)};
}

// Missing/future dates never become "freshly photographed" just because they were uploaded now.
export function comparePhotoFreshness(a, b) {
  const left=photoTime(a), right=photoTime(b);
  const tier=value=>value.status==='known'?0:value.status==='future'?2:1;
  return tier(left)-tier(right) ||
    (left.status==='known' && right.status==='known' ? right.timestamp-left.timestamp : 0) ||
    (timestamp(b.created_at)-timestamp(a.created_at) || 0) || String(a.id).localeCompare(String(b.id));
}

export function photoTimeLabel(post) {
  const time=photoTime(post);
  if(time.status==='known')return '撮影 '+new Date(time.taken_at).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})+
    (time.timezone_assumed?'（日本時間として評価）':time.timezone_verified?'':'（保存された日時で評価）');
  if(time.status==='future')return '撮影日時が未来（要確認）';
  return '撮影日時不明';
}

export function assessPhotoLocation(post) {
  const time=photoTime(post), gps=post.gps || {};
  const distance=gps.current_distance ?? gps.distance;
  const accuracy=gps.current_accuracy ?? gps.accuracy;
  const timed=time.status==='known';
  const travel=timed ? time.age_ms/3600000*PHOTO_POLICY.speed_kmh*1000 : 0;
  const allowance=PHOTO_POLICY.base_meters+travel;
  const result={status:'unknown',label:'判定不可',time_status:time.status,
    speed_kmh:PHOTO_POLICY.speed_kmh,base_meters:PHOTO_POLICY.base_meters,
    allowance_meters:Math.round(allowance),...(timed?{age_seconds:Math.floor(time.age_ms/1000)}:{})};
  const disclaimer='直線距離と時速40kmの参考上限による評価です。実際の移動経路や写真の真偽は証明しません。';
  if(gps.status==='unknown' || !Number.isFinite(distance) || distance<0 || !Number.isFinite(accuracy) ||
    accuracy<0 || accuracy>PHOTO_POLICY.max_accuracy_meters) {
    return {...result,reason:'投稿時の現在地や測位精度を確認できないため、撮影時刻との移動整合性は判定不可です。'};
  }
  Object.assign(result,{distance,accuracy,allowance_meters:Math.round(allowance+accuracy)});
  // Do not let an old timestamp conceal an abnormal GPS trace.
  if(gps.motion_anomaly || /不自然な位置移動/.test(gps.reason || '')) {
    return {...result,status:'attention',label:'位置・時刻の整合性に注意',
      reason:'短時間での不自然な位置移動があるため、古い撮影日時による距離の緩和は適用しません。'+disclaimer};
  }
  if(!timed) {
    const far=distance>PHOTO_POLICY.base_meters+accuracy;
    return {...result,status:far?'attention':'unknown',label:far?'位置・時刻の整合性に注意':'判定不可',
      reason:time.reason+'時間による距離の緩和は行わず、300m＋測位誤差で比較しています。'+disclaimer};
  }
  const ok=distance<=allowance+accuracy;
  return {...result,status:ok?'consistent':'attention',label:ok?'移動の参考範囲内':'位置・時刻の整合性に注意',
    reason:'撮影から投稿まで約'+(time.age_ms/60000).toLocaleString('ja-JP',{maximumFractionDigits:1})+
      '分。投稿時の現在地と指定地点の距離は約'+distance.toLocaleString('ja-JP')+'m、許容距離は約'+
      result.allowance_meters.toLocaleString('ja-JP')+'m（移動分＋300m＋測位誤差）です。'+
      (ok?'参考範囲内です。':'参考範囲を超えています。')+
      (time.timezone_assumed?'時差情報がないため日本時間（UTC+09:00）として参考評価しています。':
        time.timezone_verified?'':'元の時差情報がないため、保存された撮影日時で参考評価しています。')+disclaimer};
}
