import { postLifecycle, lifecycleLabel } from './lifecycle.js';
import { recentVotes, MIN_RECENT_VOTES, hasSituationDisagreement } from './vote-policy.js';
import { verificationSummary, aiInvolvementSuspected, verificationDetailPolarities } from './verification-summary.js';
import { groupIncidents, incidentTimeline, distanceMeters, selectIncidentGroups, groupMapTarget } from './incidents.js';
import { assessPhotoLocation, photoTimeLabel } from './photo-evidence.js';

const $ = id => document.getElementById(id);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date = value => new Date(value).toLocaleString('ja-JP',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
let posts=[], composing=false, picking=false, watch=null, gpsTimer=null, gpsStaleTimer=null, samples=[], gpsPositioned=false, imageData=null, previewURL=null, pickingPin=null, currentPin=null, activeDetail=null;
let manualPoint=false;
let activeDetailPost=null;
function toast(message) { $('toast').textContent=message; $('toast').hidden=false; clearTimeout(toast.timer); toast.timer=setTimeout(()=>$('toast').hidden=true,5500); }
// モーダルダイアログはTop Layerに表示されトーストが裏に隠れるため、ダイアログ内にもエラーを表示する
function setFormError(id, message='') { const element=$(id); if(!element)return; element.textContent=message; element.hidden=!message; }
let browserClientId;
function clientIdentifier() {
  if (browserClientId) return browserClientId;
  try { browserClientId = localStorage.getItem('disaster-map-voter'); } catch {}
  if (!/^[a-f0-9]{64}$/.test(browserClientId || '')) {
    browserClientId = Array.from(crypto.getRandomValues(new Uint8Array(32)),byte => byte.toString(16).padStart(2,'0')).join('');
    try { localStorage.setItem('disaster-map-voter',browserClientId); } catch {}
  }
  return browserClientId;
}
async function api(url, options={}) {
  const headers = new Headers(options.headers);
  if (options.method && options.method !== 'GET') headers.set('X-Client-Id',clientIdentifier());
  const response = await fetch(url,{...options,headers});
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error || '通信に失敗しました。'),{status:response.status});
  return value;
}

const map=L.map('map',{zoomControl:false}).setView([35.6812,139.7671],14);
L.control.zoom({position:'topright'}).addTo(map);
const tiles=L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'}).addTo(map);
let tileErrorShown=false;
tiles.on('tileerror',()=>{if(!tileErrorShown){toast('背景地図を取得できません。ネット接続を確認してください。');tileErrorShown=true;}});
const markers=L.layerGroup().addTo(map);
const hazardTypes = new Map([
  ['flood', ['水', '浸水']], ['landslide', ['土', '土砂災害']], ['fire', ['火', '火災']],
  ['road', ['道', '道路障害']], ['building', ['建', '建物被害']], ['utility', ['停', 'ライフライン被害']],
  ['other', ['他', 'その他の被害']]
]);
const hazardLevels = new Map([['high','危険度：高'], ['caution','注意'], ['unknown','判断困難']]);

function hazardDisplay(post) {
  const hazard = post.hazard;
  if (hazard?.status === 'complete') {
    const [symbol, type] = hazardTypes.get(hazard.category) || ['？', '種類不明'];
    // AIによる生成・加工が疑われる写真は、AI推定の危険度を使わず「判断困難」に固定する
    if (aiInvolvementSuspected(post)) {
      return { symbol, level:'unknown', label: type + ' · ' + hazardLevels.get('unknown') + '（AI関与の疑い）',
        reason: '写真にAIによる生成・加工の疑いがあるため、危険度は判断困難としています。' +
          (hazard.reason ? '（参考：AIの推定理由「' + hazard.reason + '」）' : '') };
    }
    const level = hazardLevels.has(hazard.level) ? hazard.level : 'unknown';
    return { symbol, level, label: type + ' · ' + hazardLevels.get(level), reason: hazard.reason };
  }
  const pending = hazard?.status === 'pending' && Date.now() - Date.parse(hazard.started_at) < 120000;
  const label = pending ? '判定中' : hazard ? '判定できず' : '未判定';
  return { symbol:'？', level:'unknown', label, reason:hazard?.reason };
}

function photoVoteSummary(votes = {}) {
  const recent = recentVotes(votes);
  const {genuine,false:fake,total} = recent;
  const percent = count => total ? (100 * count / total).toLocaleString('ja-JP',{maximumFractionDigits:1}) : '0';
  const results = total ? '<div class="vote-results"><div><span>現在の状況と合う</span><strong>' +
    percent(genuine) + '<small>％</small></strong><span>' + genuine + '票</span></div>' +
    '<div><span>現在の状況と異なる</span><strong>' + percent(fake) + '<small>％</small></strong><span>' + fake + '票</span></div></div>' :
    '<p class="vote-empty">直近24時間の回答はまだありません。</p>';
  const history = (votes.activity || []).filter(entry => Date.parse(entry.at) <= Date.now()-24*3600000);
  return results + '<p class="vote-total">直近24時間 · 合計 ' + total + '票 · 位置確認済み ' +
    (recent.verified_genuine+recent.verified_false) + '票' +
    (recent.latest_at ? '<br>最新の回答 ' + date(recent.latest_at) : '') + '</p>' +
    (total > 0 && total < MIN_RECENT_VOTES ? '<p class="vote-reference">回答が少ないため参考情報です。5票以上で地図の注意表示に反映します。</p>' : '') +
    (history.length || recent.undated ? '<details class="vote-guidance"><summary>過去の回答を見る</summary><p>24時間より前の回答 ' + recent.historical +
      '票 · 回答日時不明の過去票 ' + recent.undated + '票。現在の集計には含めていません。</p>' +
      history.slice(0,20).map(entry => '<p>' + date(entry.at) + ' · 合う ' + entry.genuine + '票／異なる ' + entry.false + '票</p>').join('') +
      '<p>各ブラウザの最新回答を表示しています。再回答すると内容と日時が更新されます。過去の明細は新しい順に最大20件表示します。</p></details>' : '');
}

function refreshVisibleVoteSummary() {
  if (!activeDetailPost || !$('detail').open) return;
  const latest = posts.find(post => post.id === activeDetail);
  if (latest) activeDetailPost.photo_votes = latest.photo_votes;
  const summary = $('photo-vote-summary');
  if (!summary) return;
  const historyOpen = summary.querySelector('details')?.open;
  summary.innerHTML = photoVoteSummary(activeDetailPost.photo_votes);
  if (historyOpen && summary.querySelector('details')) summary.querySelector('details').open = true;
  $('verification-summary').innerHTML = verificationSummaryHTML(activeDetailPost);
}


function summaryItemsHTML(items) {
  const sourceLabel = { system:'システムの確認', author:'投稿者の報告', community:'現地からの回答' };
  return '<ul>' + items.map(item =>
    '<li><span class="source-badge source-' + item.source + '">' + sourceLabel[item.source] + '</span> ' + escape(item.text) + '</li>'
  ).join('') + '</ul>';
}

function verificationSummaryHTML(post) {
  const result = verificationSummary(post);
  const verdict = result.verdict;
  const groups = result.groups;
  // プラス・マイナス・未確認を色分けして並べ、結論の目安を一目で把握できるようにする
  return '<section class="verification-summary summary-' + result.tone + '" aria-label="確認結果のまとめ">' +
    '<div class="summary-verdict verdict-' + verdict.level + '"><span class="verdict-pill">' + escape(verdict.label) + '</span>' +
    '<div><h2>' + escape(result.title) + '</h2><p class="verdict-desc">' + escape(verdict.description) + '</p></div></div>' +
    (groups.negative.length ? '<div class="summary-group group-negative"><h3>! 注意が必要な点（' + groups.negative.length + '件）</h3>' + summaryItemsHTML(groups.negative) + '</div>' : '') +
    (groups.positive.length ? '<div class="summary-group group-positive"><h3>✓ 信頼性を支える手がかり（' + groups.positive.length + '件）</h3>' + summaryItemsHTML(groups.positive) + '</div>' : '') +
    (groups.neutral.length ? '<details class="summary-group group-neutral"><summary>− まだ確認できていない点・補足（' + groups.neutral.length + '件）</summary>' + summaryItemsHTML(groups.neutral) + '</details>' : '') +
    '</section>';
}

let voteLocation = null;

function cancelPendingVote(job, message) {
  if (!job.pendingChoice) return;
  job.pendingChoice = null;
  job.panel.querySelectorAll('[data-photo-vote]').forEach(button => button.ariaPressed = 'false');
  job.panel.querySelector('#vote-pending-state').textContent = message;
}

async function submitPhotoVote(choice, panel, id) {
  if (voteLocation?.id !== id || ['away','unknown'].includes(voteLocation.status) ||
      (voteLocation.status === 'verified' && Date.now() - voteLocation.samples.at(-1).recorded_at >= 30000)) {
    startVoteLocation(panel, id);
  }
  const job = voteLocation;
  if (!job || job.id !== id || job.submitting) return;
  if (['away','unknown'].includes(job.status)) {
    toast('位置情報を確認できません。位置情報の許可を確認して再度投票してください。');
    return;
  }
  job.pendingChoice = choice;
  panel.querySelectorAll('[data-photo-vote]').forEach(button => {
    button.ariaPressed = String(button.dataset.photoVote === choice);
  });
  panel.querySelector('#vote-pending-state').textContent =
    (choice === 'genuine' ? '「現在の状況と合う」' : '「現在の状況と異なる」') + 'の投票を仮受付しました。位置確認後に確定します。';
  if (job.status === 'verified') await commitPhotoVote(choice, panel, id);
}

function setVoteLocationState(job, status, message) {
  job.status = status;
  if (['away','unknown'].includes(status)) cancelPendingVote(job, '位置を確認できないため、仮受付を取り消しました。');
  job.panel.querySelector('#vote-location-state').textContent = message;
  job.panel.querySelector('#vote-location-state').className = 'vote-location-' + status;
  job.panel.querySelectorAll('[data-photo-vote]').forEach(button => {
    button.disabled = job.submitting;
  });
}

function stopVoteLocation() {
  if (!voteLocation) return;
  cancelPendingVote(voteLocation, '画面を閉じたか再確認を開始したため、仮受付を取り消しました。');
  navigator.geolocation?.clearWatch(voteLocation.watch);
  clearTimeout(voteLocation.timer);
  clearTimeout(voteLocation.expiry);
  clearTimeout(voteLocation.checkTimer);
  voteLocation = null;
}

async function updateVoteLocation(job) {
  const delay = job.lastCheck === undefined ? 0 : Math.max(0,job.lastCheck + 2000 - Date.now());
  if (delay) {
    clearTimeout(job.checkTimer);
    job.checkTimer = setTimeout(() => { if (voteLocation === job) void updateVoteLocation(job); },delay);
    return;
  }
  job.lastCheck = Date.now();
  const revision = ++job.revision;
  setVoteLocationState(job, 'checking', '投稿地点との距離を確認しています。');
  try {
    const result = await api('/api/posts/' + job.id + '/vote-location', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({samples:job.samples}),signal:AbortSignal.timeout(15000)
    });
    if (voteLocation !== job || revision !== job.revision || !job.panel.isConnected) return;
    const latest = job.samples.at(-1);
    if (!latest || Date.now() - latest.recorded_at >= 30000) {
      setVoteLocationState(job, 'unknown', '新しい位置情報を取得できていません。投票を停止しています。');
      return;
    }
    setVoteLocationState(job, result.status, result.reason);
    if (result.status === 'verified' && job.pendingChoice && !job.submitting) {
      void commitPhotoVote(job.pendingChoice, job.panel, job.id);
    }
  } catch (error) {
    if (voteLocation === job && revision === job.revision) {
      setVoteLocationState(job, 'unknown', error.message);
    }
  }
}

function startVoteLocation(panel, id) {
  stopVoteLocation();
  const job = {id,panel,samples:[],status:'collecting',started:Date.now(),revision:0,ready:false,submitting:false,pendingChoice:null};
  setVoteLocationState(job, 'collecting', '現在地を確認中です（最大30秒）。');
  if (!navigator.geolocation) {
    setVoteLocationState(job, 'unknown', 'このブラウザでは位置情報を利用できません。');
    return;
  }
  voteLocation = job;
  job.watch = navigator.geolocation.watchPosition(position => {
    if (voteLocation !== job) return;
    const sample = {latitude:position.coords.latitude,longitude:position.coords.longitude,
      accuracy:position.coords.accuracy,recorded_at:position.timestamp};
    const now = Date.now();
    if (sample.recorded_at < job.started - 1000 || sample.recorded_at > now + 5000 ||
        now - sample.recorded_at >= 30000 ||
        (job.samples.length && sample.recorded_at <= job.samples.at(-1).recorded_at)) return;
    job.revision++;
    job.samples.push(sample);
    // 配列内の最新測位との差も30秒以内に保ち、サーバー側の31秒上限と整合させる
    job.samples = job.samples
      .filter(item => now - item.recorded_at <= 30000 && sample.recorded_at - item.recorded_at <= 30000)
      .slice(-120);
    clearTimeout(job.expiry);
    job.expiry = setTimeout(() => {
      if (voteLocation !== job) return;
      job.revision++;
      setVoteLocationState(job, 'unknown', '位置情報の更新が途切れました。投票を停止しています。');
    }, Math.max(0,sample.recorded_at + 30000 - now));
    if (job.samples.length >= 3 && sample.recorded_at - job.samples[0].recorded_at >= 5000) {
      job.ready = true;
      clearTimeout(job.timer);
    }
    if (job.ready) {
      void updateVoteLocation(job);
    } else {
      setVoteLocationState(job, 'collecting', '現在地を確認中 · ' + job.samples.length +
        '件 / 精度 約' + Math.round(sample.accuracy) + 'm（最大30秒）');
    }
  }, error => {
    if (voteLocation !== job) return;
    job.revision++;
    setVoteLocationState(job, 'unknown', error.code === 1 ?
      '位置情報が許可されていません。許可して再確認してください。' :
      '現在地を取得できません。投票を停止しています。');
    if (error.code === 1) stopVoteLocation();
  }, {enableHighAccuracy:true,maximumAge:0,timeout:15000});
  job.timer = setTimeout(() => {
    if (voteLocation !== job) return;
    job.ready = true;
    void updateVoteLocation(job);
  },30000);
}


function photoVoteSection(post) {
  return '<section id="photo-vote" class="vote-panel" aria-labelledby="vote-heading">' +
    '<h2 id="vote-heading">現地の人の判断</h2>' +
    '<div id="photo-vote-summary" aria-live="polite">' + photoVoteSummary(post.photo_votes) + '</div>' +
    '<p class="vote-question">写真は、現在の現地の状況と合っていますか？</p>' +
    '<p class="vote-hint">撮影日時と現在の状況を見比べて回答してください。500m以内と確認できたら確定します。現在の状況を共有するための投票です。</p>' +
    '<div class="vote-actions"><button type="button" class="vote-choice vote-agree" data-photo-vote="genuine" aria-pressed="false">現在の状況と合う</button>' +
    '<button type="button" class="vote-choice vote-disagree" data-photo-vote="false" aria-pressed="false">現在の状況と異なる</button></div>' +
    '<div class="vote-feedback"><p id="vote-pending-state" role="status">どちらかを選んで投票できます。</p>' +
    '<p id="vote-location-state" role="status">位置確認は投票を選ぶと開始します。</p></div>' +
    '<details class="vote-guidance"><summary>位置確認と投票について</summary><p>確認中の票は仮受付です。位置を確認できない場合や、確定前にこの画面を閉じた場合は取り消されます。もう一度投票を選ぶと再確認できます。</p>' +
    '<p>最初の確認は最大30秒です。この画面を閉じるまで位置情報を継続取得し、範囲外や更新停止時は確定を止めます。位置情報そのものは保存・公開しません。今いる場所の確認であり、投稿時点の状況を見た証明ではありません。同じブラウザからの再投票は前の票を置き換えます。</p></details></section>';
}

async function commitPhotoVote(choice, panel, id) {
  const job = voteLocation;
  if (job?.id !== id || job.status !== 'verified' || job.submitting || Date.now() - job.samples.at(-1).recorded_at >= 30000) {
    toast('現在地を確認してから投票してください。');
    return;
  }
  const buttons = panel.querySelectorAll('[data-photo-vote]');
  job.submitting = true;
  job.pendingChoice = null;
  panel.querySelector('#vote-pending-state').textContent = '位置を確認しました。投票を確定しています。';
  buttons.forEach(button => button.disabled = true);
  try {
    const key = 'disaster-map-voter';
    let voter = localStorage.getItem(key);
    if (!voter) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      voter = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(key, voter);
    }
    const votes = await api('/api/posts/' + id + '/vote', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voter, choice, samples:job.samples })
    });
    panel.querySelector('#photo-vote-summary').innerHTML = photoVoteSummary(votes);
    if (activeDetail === id && activeDetailPost) {
      activeDetailPost.photo_votes = votes;
      $('verification-summary').innerHTML = verificationSummaryHTML(activeDetailPost);
    }
    const post = posts.find(post => post.id === id);
    if (post) {
      post.photo_votes = votes;
      renderFeed();
    }
    panel.querySelector('#vote-pending-state').textContent = '投票を確定しました。';
    toast('投票を保存しました。');
  } catch (error) {
    panel.querySelector('#vote-pending-state').textContent = '投票を確定できませんでした。' + (error.message || '再度投票してください。');
    toast(error.message || '投票を保存できませんでした。');
  } finally {
    job.submitting = false;
    buttons.forEach(button => button.disabled = voteLocation !== job);
  }
}

function synthidReviewHTML(post) {
  const review = post.synthid_review;
  const labels = {detected:'電子透かしを検出との報告',not_detected:'電子透かし未検出との報告',inconclusive:'判断できずとの報告'};
  return '<section class="verification-block"><strong>SynthIDの手動確認 · ' +
    (labels[review?.result] || '未確認') + '</strong>' +
    (review ? '<p>投稿者による確認結果の記録 · ' +
      (review.tool === 'detector' ? 'SynthID Detector' : 'Gemini') + '<br>確認画像 ' +
      (review.image_source === 'original' ? '投稿前の元画像' : '公開用の変換済み画像') +
      '<br>記録日時 ' + date(review.recorded_at) + '</p><p>' + escape(review.note) + '</p>' : '') +
    '<p><a href="https://synthid.com/" target="_blank" rel="noopener noreferrer">Google公式のSynthID Detectorを開く ↗</a></p>' +
    '<small>投稿者が公式ツールで確認し、管理リンクから記録する機能です。透かしが検出されても、生成したサービスは公式ツールの結果で確認してください。未検出でもAI生成の可能性はあります。</small></section>';
}

function fillSynthidReview(post) {
  const review = post.synthid_review;
  $('synthid-result').value = review?.result || '';
  $('synthid-tool').value = review?.tool || 'detector';
  $('synthid-source').value = review?.image_source || 'original';
  $('synthid-note').value = review?.note || '';
  $('synthid-confirmed').checked = false;
  $('synthid-photo').href = post.image_url;
}

$('synthid-review-form').onsubmit = async event => {
  event.preventDefault();
  setFormError('manage-error');
  const button = $('save-synthid');
  button.disabled = true;
  try {
    await api('/api/posts/' + manager.id + '/synthid-review', {
      method:'PUT',headers:{'Content-Type':'application/json',Authorization:'Bearer ' + manager.token},
      body:JSON.stringify({result:$('synthid-result').value,tool:$('synthid-tool').value,
        image_source:$('synthid-source').value,note:$('synthid-note').value,confirmed:$('synthid-confirmed').checked})
    });
    toast('SynthIDの手動確認結果を保存しました。');
    await refresh();
  } catch (error) { setFormError('manage-error', error.message); toast(error.message); }
  finally { button.disabled = false; }
};

function provenanceHTML(post) {
  const result = post.provenance;
  const labels = {
    ai_generated:'AI生成の記録あり',ai_edited:'AI編集・生成素材の使用記録あり',
    verified:'生成・編集情報を確認',not_present:'記録なし',
    invalid:'署名の破損・不一致',untrusted:'署名の発行元を確認できず',unavailable:'確認できず'
  };
  return '<section class="verification-block"><strong>AI生成の署名情報（C2PA） · ' +
    (labels[result?.status] || '未確認') + '</strong><p>' +
    escape(result?.reason || 'この投稿は生成元の検証に対応する前に保存されています。') + '</p>' +
    (result?.issuer ? '<p>署名の発行元 ' + escape(result.issuer) + '</p>' : '') +
    (result?.checked_at ? '<small>投稿時の元画像を検証 · ' + date(result.checked_at) + '</small><br>' : '') +
    '<small>署名情報がなくてもAI生成の可能性はあります。撮影場所・日時や投稿内容の真偽は、現地情報と合わせて確認してください。</small></section>';
}

// 詳しい確認結果の各項目を「確認できた・不明・デマの可能性が高い」の3つに分けて並べる
function verificationDetailGroupsHTML(p) {
  const polarity = verificationDetailPolarities(p);
  const blocks = [
    ['hazard', hazardDetails(p)],
    ['provenance', provenanceHTML(p)],
    ['synthid', synthidReviewHTML(p)],
    ['location', photoLocationHTML(p)],
    ['ai', `<section class="verification-block"><strong>◇ ${aiLabel(p)}</strong><p>${escape(p.ai.reason)}</p><small>AIが周辺画像と場所の特徴を比べた参考情報です。投稿内容の真偽を保証しません。</small></section>`],
    ['streetview', streetviewHTML(p)],
    ['metadata', `<section class="verification-block"><strong>写真メタデータ · ${escape(p.metadata.status)}</strong><p>撮影日時：${escape(photoTimeLabel(p))}<br>カメラ：${escape(p.metadata.camera || '確認できない')}<br>編集ソフト：${escape(p.metadata.software || '確認できない')}<br>写真の位置情報：${escape(p.metadata.location || '確認できない')}</p>${p.metadata.warnings.map(w=>`<p>${escape(w)}</p>`).join('')}<small>メタデータがないことは、写真が未編集である証明にはなりません。公開画像からメタデータを除去しています。</small></section>`]
  ];
  const groups = [
    ['positive', '✓ 確認できた'],
    ['neutral', '− 不明'],
    ['negative', '! デマの可能性が高い']
  ];
  return groups.map(([key, title]) => {
    const items = blocks.filter(([name]) => polarity[name] === key).map(([, html]) => html);
    return `<section class="detail-group detail-group-${key}"><h3>${title}（${items.length}件）</h3>${items.length ? items.join('') : '<p class="muted">該当する項目はありません。</p>'}</section>`;
  }).join('');
}
function hazardDetails(post) {
  const { label, reason } = hazardDisplay(post);
  return '<section class="verification-block"><strong>被災状況のAI推定 · ' + label + '</strong>' +
    (reason ? '<p>' + escape(reason) + '</p>' : '') +
    '<br><small>投稿時点の情報です。避難などの判断には自治体の公式情報を確認してください。</small></section>';
}
// 投稿時の現在地と指定場所の一致状況を分かりやすいラベルに変換する
function photoLocationHTML(post) {
  const result=assessPhotoLocation(post);
  return '<section class="verification-block"><strong>⌖ GPS・撮影日時 · '+escape(result.label)+
    '</strong><p>'+escape(photoTimeLabel(post))+'</p><p>'+escape(result.reason)+
    '</p><small>撮影時刻から投稿時点までを比較します。閲覧者の現在地は使いません。日時不明・未来・時差未確認の場合は時間による緩和を行いません。古い写真は表示順位を下げ、撮影時刻を表示期限の起点にします。</small></section>';
}
function gpsLabel(p) {const result=assessPhotoLocation(p);return result.status==='consistent'?'位置・時刻：参考範囲内':result.status==='attention'?'位置・時刻：注意が必要':'位置・時刻：判定不可';}
// 周辺画像との比較結果であることを明示したAI比較ラベルを返す
function aiLabel(p) {return p.ai.status==='pending'?'周辺画像との場所比較（AI）：確認中':p.ai.status!=='complete'?'周辺画像との場所比較（AI）：確認できず':({consistent:'周辺画像との場所比較（AI）：一致の可能性が高い',inconsistent:'周辺画像との場所比較（AI）：不一致の可能性が高い',unknown:'周辺画像との場所比較（AI）：判断困難'}[p.ai.result]);}
const DIRECTIONS={0:'北',90:'東',180:'南',270:'西'};
function streetviewHTML(p) {
  const s=p.streetview;
  if(!s)return '<section class="verification-block"><strong>ストリートビュー · 未保存</strong><p>この投稿にはストリートビュー画像を保存していません。下のリンクから確認できます。</p></section>';
  if(s.status!=='available')return `<section class="verification-block"><strong>ストリートビュー · 取得できませんでした</strong><p>${escape(s.reason)}</p></section>`;
  const copyright=escape(s.copyright||'© Google');
  if(s.images?.length)return `<section class="verification-block"><strong>◫ ストリートビュー（東西南北の4方向）</strong><p class="muted">上の投稿写真と同じ建物・道路・看板がないか、4方向から探してください。</p><div class="compare">${s.images.map(v=>`<figure><a href="${v.image_url}" target="_blank" rel="noopener noreferrer"><img src="${v.image_url}" alt="ストリートビュー（${DIRECTIONS[v.heading]}向き）" loading="lazy"></a><figcaption>${DIRECTIONS[v.heading]}向き</figcaption></figure>`).join('')}</div><small>${copyright} · ${escape(s.captured||'撮影時期不明')}頃 · 約${Number(s.distance)}m離れた地点から撮影 · 画像をタップすると拡大します。撮影時期が古い場合や、災害で景色が変わっている場合があります。AIが判断できなくても、ご自身の目で見比べてください。</small></section>`;
  // Posts saved before the four-direction capture have a single image.
  return `<section class="verification-block"><strong>◫ 投稿写真とストリートビューの見比べ</strong><div class="compare"><figure><a href="${p.image_url}" target="_blank" rel="noopener noreferrer"><img src="${p.image_url}" alt="投稿写真" loading="lazy"></a><figcaption>投稿写真</figcaption></figure><figure><a href="${s.image_url}" target="_blank" rel="noopener noreferrer"><img src="${s.image_url}" alt="投稿地点周辺のストリートビュー" loading="lazy"></a><figcaption>ストリートビュー<br>${escape(s.captured||'撮影時期不明')}頃 · 約${Number(s.distance)}m離れた地点から投稿地点の方向</figcaption></figure></div><small>${copyright} · 画像をタップすると拡大します。撮影時期が古い場合や、災害で景色が変わっている場合があります。AIが判断できなくても、建物・道路・看板などをご自身の目で見比べてください。</small></section>`;
}
function showIncident(group) {
  const latest = group.posts.reduce((a,b) =>
    postLifecycle(a).confirmed_at > postLifecycle(b).confirmed_at ? a : b);
  const type = hazardTypes.get(group.category)?.[1] || '種類不明';
  $('incident-title').textContent = type + 'の報告 · ' + group.posts.length + '件';
  $('incident-content').innerHTML = '<p class="muted">最終確認 ' +
    date(postLifecycle(latest).confirmed_at) +
    ' · 現在表示中 ' + group.active.length + '件</p>' +
    '<p class="muted">点線は報告地点が集まる目安です。被害の境界や通行可能な範囲を示すものではありません。</p>' +
    '<button class="secondary" data-group-feedback="' + group.posts[0].id + '">まとまりが違うと報告する</button><p class="muted">' + (group.manual?'管理リンクによる手動調整あり':'距離・種類・時期に基づく自動のまとまり') + '</p><ol class="incident-timeline">' + incidentTimeline(group).map(event =>
      '<li><time>' + escape(photoTimeLabel(event.post)) + '</time><p class="muted">' + date(event.time) + ' 投稿</p><h3>' + event.label + '</h3>' +
      (event.image ? '<img src="' + escape(event.image) + '" alt="現地の報告写真" loading="lazy">' : '') +
      '<p>' + escape(event.note) + '</p><p class="muted">' + escape(lifecycleLabel(event.post)) + '</p><button class="secondary" data-timeline-post="' +
      event.post.id + '">投稿の詳細を開く</button></li>').join('') + '</ol>';
  // 投稿詳細と同じ右側のパネルに出すので、開いている詳細は閉じる
  if ($('detail').open) $('detail').close();
  if (!$('incident').open) $('incident').show();
  $('incident').scrollTop = 0;
}

$('incident-content').onclick = event => {
  const feedback=event.target.closest('[data-group-feedback]');
  if(feedback){void sendGroupFeedback(feedback.dataset.groupFeedback);return;}
  const button = event.target.closest('[data-timeline-post]');
  if (!button) return;
  $('incident').close();
  void showDetail(button.dataset.timelinePost);
};

function bindIncidentInfo(layer, label, group) {
  if (window.matchMedia('(hover: none), (pointer: coarse)').matches) {
    const content = document.createElement('div');
    const summary = document.createElement('p');
    summary.textContent = label;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = '時系列を見る';
    button.addEventListener('click', () => {
      layer.closePopup();
      if (!picking) showIncident(group);
    });
    content.append(summary, button);
    return layer.bindPopup(content).on('popupopen', () => { if (picking) layer.closePopup(); });
  }
  return layer.bindTooltip(label, {
    permanent:false,sticky:true,direction:'top',className:'incident-label'
  }).on('click', () => { if (!picking) showIncident(group); });
}


// 複数件の投稿が集まるインシデントについて、報告地点を囲む目安の円を描画する
function renderIncidentAreas(visibleGroups, archive) {
  for (const group of visibleGroups) {
    const { members } = groupMapTarget(group, archive);
    if (members.length < 2) continue;
    const center = {
      latitude:members.reduce((sum,post) => sum + post.latitude, 0) / members.length,
      longitude:members.reduce((sum,post) => sum + post.longitude, 0) / members.length
    };
    const radius = Math.max(...members.map(post => distanceMeters(center, post))) + 30;
    const type = hazardTypes.get(group.category)?.[1] || '種類不明';
    const latest = members.reduce((a,b) => postLifecycle(a).confirmed_at > postLifecycle(b).confirmed_at ? a : b);
    const label = (archive ? '履歴 · ' : '') + type + 'の報告が集まる範囲 · ' + members.length + '件 · 最新の投稿 ' + date(members.reduce((a,b)=>a.created_at>b.created_at?a:b).created_at) + ' · 点線は投稿地点から作った目安です';
    const area = L.circle([center.latitude,center.longitude], {
      radius, color:'#476b80', weight:2, dashArray:'6 5', fillOpacity:0.1
    });
    bindIncidentInfo(area, label, group).addTo(markers);
  }
}

// 一覧と地図は同じ撮影日時順・同じ代表投稿で再描画する。
function renderFeed() {
  const query = $('search').value;
  const archive = $('post-view').value === 'archive';
  const visibleGroups = selectIncidentGroups(posts, { query, archive });
  $('count').textContent = visibleGroups.length;
  $('feed').innerHTML = visibleGroups.length ? visibleGroups.map(group => {
    const latest = groupMapTarget(group, archive).representative;
    const label = hazardTypes.get(group.category)?.[1] || '種類不明';
    const verdict = verificationSummary(latest).verdict;
    const verdictClass = verdict.level === 'good' ? 'good' : (verdict.level === 'danger' || verdict.level === 'caution') ? 'attention' : 'unknown';
    return '<button class="report-card" data-post="' + latest.id + '"><img src="' +
      escape(latest.image_url) + '" alt="代表の投稿写真" loading="lazy"><time>' +
      escape(photoTimeLabel(latest)) + '</time><small>' + date(latest.created_at) + ' 投稿</small><p>' + escape(latest.description.slice(0,85)) +
      '</p><div class="tags"><span class="tag">' + label + ' · 投稿' + group.posts.length +
      '件</span><span class="tag ' + verdictClass + '">' + escape(verdict.label) +
      '</span><span class="tag unknown">' + (group.active.length?'現在の投稿に表示中':group.posts.some(post=>postLifecycle(post).status==='expired')?'期限切れ・現在の状況は未確認':'解消の確認報告あり') +
      '</span></div></button>';
  }).join('') : '<div class="empty"><h3>該当する投稿がありません</h3></div>';
  markers.clearLayers();

  renderIncidentAreas(visibleGroups, archive);
  for (const group of visibleGroups) {
    const { members, representative } = groupMapTarget(group, archive);
    if (!representative) continue;
    const { symbol, level, label } = hazardDisplay(representative);
    const flagged = members.some(post => {
      return hasSituationDisagreement(post.photo_votes);
    });
    const baseLabel = archive ? label + '（履歴）' : label;
    const markerLabel = flagged ? baseLabel + ' · 現在の状況との相違報告あり（直近24時間・5票以上）' : baseLabel;
    const icon = L.divIcon({
      className: 'hazard-marker hazard-' + level + (flagged ? ' hazard-marker-flagged' : ''),
      html: '<span aria-hidden="true">' + symbol + '</span>',
      iconSize: [32, 32], iconAnchor: [16, 32], tooltipAnchor: [0, -28]
    });
    const point = [members.reduce((sum,post) => sum + post.latitude,0) / members.length,
      members.reduce((sum,post) => sum + post.longitude,0) / members.length];
    const marker = L.marker(point, { icon, title: markerLabel });
    if (group.posts.length > 1 || group.resolution_reports?.length) {
      const latest = members.reduce((a,b) => postLifecycle(a).confirmed_at > postLifecycle(b).confirmed_at ? a : b);
      const summary = markerLabel + ' · ' + members.length + '件 · 最終確認 ' + date(postLifecycle(latest).confirmed_at);
      bindIncidentInfo(marker, summary, group).addTo(markers);
    } else {
      marker.bindTooltip(markerLabel, {direction:'top'})
        .on('click', () => { if (!picking) showDetail(representative.id); }).addTo(markers);
    }
  }
}
async function refresh() {posts=await api('/api/posts');renderFeed();refreshVisibleVoteSummary();}
$('refresh').onclick=()=>refresh().then(()=>toast('最新の投稿を取得しました。')).catch(e=>toast(e.message));
$('search').oninput=renderFeed;
$('post-view').onchange=renderFeed;
setInterval(() => { renderFeed(); refreshVisibleVoteSummary(); }, 30000);
$('feed').onclick = event => {
  if (picking) return;
  const card = event.target.closest('[data-post]');
  if (!card) return;
  const group = groupIncidents(posts).find(group => group.posts.some(post => post.id === card.dataset.post));
  if (group && (group.posts.length > 1 || group.resolution_reports?.length)) showIncident(group);
  else void showDetail(card.dataset.post);
};
function setPoint(lat,lng){$('latitude').value=lat.toFixed(6);$('longitude').value=lng.toFixed(6);if(pickingPin)map.removeLayer(pickingPin);pickingPin=L.circleMarker([lat,lng],{radius:12,color:'#245748',weight:3,fillOpacity:.25,interactive:false}).addTo(map);}
function stopGPS(){if(watch!==null)navigator.geolocation.clearWatch(watch);watch=null;clearTimeout(gpsTimer);gpsTimer=null;clearTimeout(gpsStaleTimer);gpsStaleTimer=null;}
// フォームを開いている間はGPS監視を継続し、最新測位から30秒以内のデータだけを残す
const GPS_WINDOW_MS=30000;
const GPS_STALE_MS=90000;
function pruneGPSSamples(list,latestTime){
  return list
    .filter(sample=>Number.isFinite(sample.recorded_at)&&latestTime-sample.recorded_at>=0&&latestTime-sample.recorded_at<=GPS_WINDOW_MS)
    .sort((a,b)=>a.recorded_at-b.recorded_at)
    .slice(-120);
}
function startGPS(){
  stopGPS(); samples=[]; gpsPositioned=false;
  if(!navigator.geolocation){$('gps-state').textContent='このブラウザはGPSを利用できません。場所は手動で指定できます。';return;}
  $('gps-state').textContent='取得許可を確認中…（直近30秒分を保持）';
  watch=navigator.geolocation.watchPosition(position=>{
    const sample={latitude:position.coords.latitude,longitude:position.coords.longitude,accuracy:position.coords.accuracy,recorded_at:position.timestamp};
    // 未来時刻や直前以前（同一・逆行）のキャッシュ測位は除外する
    if(!Number.isFinite(sample.recorded_at)||sample.recorded_at>Date.now()+5000)return;
    if(samples.length&&sample.recorded_at<=samples[samples.length-1].recorded_at)return;
    samples=pruneGPSSamples([...samples,sample],sample.recorded_at);
    if(gpsTimer!==null){clearTimeout(gpsTimer);gpsTimer=null;}
    clearTimeout(gpsStaleTimer);
    // 一定時間更新が途切れた場合に静止やOS制限による失効を知らせる
    gpsStaleTimer=setTimeout(()=>{
      gpsStaleTimer=null;
      if(samples.length)$('gps-state').textContent=`測位の更新が止まっています：${samples.length}件（送信前に「GPSを再取得」を押してください）`;
    },GPS_STALE_MS);
    if(!gpsPositioned&&!manualPoint){gpsPositioned=true;setPoint(position.coords.latitude,position.coords.longitude);map.setView([position.coords.latitude,position.coords.longitude],16);}
    $('gps-state').textContent=`取得中：${samples.length}件（直近30秒） / 測位精度 約${Math.round(position.coords.accuracy)}m`;
  },error=>{
    if(error.code===1){
      stopGPS();
      $('gps-state').textContent='位置情報は許可されていません。判定不可として投稿できます。';
      return;
    }
    // すでに測位済みの場合は取得中表示を維持し、一時エラーで監視を止めない
    if(!samples.length)$('gps-state').textContent='位置情報を取得できません。場所は手動で指定できます。';
  },{enableHighAccuracy:true,maximumAge:0,timeout:30000});
  // 初回測位が30秒以内に得られない場合のみ案内を出し、監視自体は入力完了まで継続する
  gpsTimer=setTimeout(()=>{gpsTimer=null;if(!samples.length)$('gps-state').textContent='取得できませんでした。待機を続けますが場所は手動で指定できます。';},GPS_WINDOW_MS);
}
$('new-post').onclick=()=>{
  composing=true;manualPoint=false;imageData=null;$('post-form').reset();fillRelatedPosts();$('preview').hidden=true;setFormError('compose-error');
  if(previewURL)URL.revokeObjectURL(previewURL);
  $('detail').close();const center=map.getCenter();setPoint(center.lat,center.lng);$('compose').showModal();startGPS();
};
$('retry-gps').onclick=()=>{startGPS();};
// 場所選択モードの切り替えと、既存ピン・エリア円の操作無効化をまとめて行う
function setPickingMode(active){
  picking=active;
  $('return-compose').hidden=!active;
  map.getContainer?.().classList.toggle('picking-location',active);
  if(active)map.closePopup?.();
}
function cleanupCompose(){composing=false;setPickingMode(false);stopGPS();if(pickingPin){map.removeLayer(pickingPin);pickingPin=null;}}
$('compose').addEventListener('close',()=>{if(!picking)cleanupCompose();});
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>$(b.dataset.close).close());
$('pick-location').onclick=()=>{setPickingMode(true);$('compose').close();if($('incident').open)$('incident').close();scrollMapIntoView();toast('地図をタップして投稿場所を選んでください。');};
map.on('click',e=>{if(picking){manualPoint=true;setPoint(e.latlng.lat,e.latlng.lng);}});
[$('latitude'),$('longitude')].forEach(input=>input.oninput=()=>manualPoint=true);
$('return-compose').onclick=()=>{setPickingMode(false);$('compose').showModal();};
$('photo').onchange=()=>{
  imageData=null;const file=$('photo').files[0];setFormError('compose-error');
  if(!file)return;
  if(file.size>6_000_000){$('photo').value='';$('preview').hidden=true;setFormError('compose-error','写真は6MB以下にしてください。');toast('写真は6MB以下にしてください。');return;}
  if(previewURL)URL.revokeObjectURL(previewURL);
  previewURL=URL.createObjectURL(file);$('preview').src=previewURL;$('preview').hidden=false;
};
let mapMovedByUser=false;
map.on('dragstart',()=>{mapMovedByUser=true;});
// ユーザの位置情報を取得して地図の中心に表示する。初回は地図を移動させるが、ユーザがすでに地図を動かした場合や投稿フォームを開いた場合は移動させない
// silent=trueの場合はエラーをトースト表示しない
function showCurrentLocation(silent=false){
  if(!navigator.geolocation){if(!silent)toast('位置情報を利用できません。');return;}
  navigator.geolocation.getCurrentPosition(p=>{
    const point=[p.coords.latitude,p.coords.longitude];
    if(currentPin)map.removeLayer(currentPin);
    currentPin=L.circleMarker(point,{radius:8,color:'#fff',weight:3,fillColor:'#548aba',fillOpacity:1}).addTo(map);
    if(!silent||(!mapMovedByUser&&!composing))map.setView(point,16);
  },()=>{if(!silent)toast('現在地を取得できません。ブラウザの位置情報設定をご確認ください。');},{enableHighAccuracy:true,timeout:10000});
}
$('locate').onclick=()=>{
  showCurrentLocation();
};
$('post-form').onsubmit=async event=>{
  event.preventDefault();const button=$('submit-post');button.disabled=true;button.textContent='投稿を保存中…';setFormError('compose-error');
  try{
    const file=$('photo').files[0];if(!file)throw new Error('写真を選択してください。');
    if(file.size>6_000_000)throw new Error('写真は6MB以下にしてください。');
    imageData=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error('写真を読み込めません。'));reader.readAsDataURL(file);});
    stopGPS();
    // サーバーとの時計差で弾かれないよう送信時の端末時刻も併せて送る
    const clientNow=Date.now();
    const freshSamples=samples.filter(s=>Math.abs(clientNow-s.recorded_at)<=120000);
    const result=await api('/api/posts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({description:$('description').value,latitude:Number($('latitude').value),longitude:Number($('longitude').value),samples:freshSamples,client_now:clientNow,image:imageData,ai_consent:true,hazard_consent:true,report_kind:$('report-kind').value,related_post_id:$('related-post').value})});
    const link=`${location.origin}/#manage=${result.post.id}.${result.management_token}`;
    $('compose').close();posts.unshift(result.post);renderFeed();await showDetail(result.post.id);
    if(!$('detail').open){$('detail-content').textContent='投稿は保存されました。詳細は後ほど開き直してください。';$('detail').show();}
    const box=document.createElement('section');box.className='verification-block';const title=document.createElement('strong');title.textContent='投稿を保存しました。専用の管理リンク';const anchor=document.createElement('a');anchor.href=link;anchor.className='management-link';anchor.textContent=link;const note=document.createElement('p');note.textContent='このリンクは今回のみ表示します。コピーして保管してください。リンクを知る人は編集・削除できます。';box.append(title,anchor,note);$('detail-content').prepend(box);
  }catch(e){setFormError('compose-error',e.message);toast(e.message);}finally{button.disabled=false;button.textContent='この場所の状況を投稿する →';}
};
//詳細画面
async function showDetail(id){
  stopVoteLocation();
  if($('incident').open)$('incident').close();
  try{
    const wasOpen=$('detail').open, changed=activeDetail!==id;
    const {post:p,history,priority}=await api(`/api/posts/${id}`);activeDetail=id;activeDetailPost=p;
    const preferred=history.filter(p=>priority.includes(p.id)), others=history.filter(p=>!priority.includes(p.id));
    const historyHTML=list=>list.map(h=>`<button class="history-item" data-history="${h.id}"><img src="${h.image_url}" alt="過去の投稿写真" loading="lazy"><span>${escape(photoTimeLabel(h))}<br>${date(h.created_at)} 投稿${h.id===id?' · 表示中':''}<br>${escape(h.description.slice(0,65))}</span></button>`).join('');
    $('detail-content').innerHTML=`<a class="detail-photo-link" href="${p.image_url}" target="_blank" rel="noopener noreferrer" title="写真を別タブで大きく表示"><img class="detail-photo" src="${p.image_url}" alt="現地の投稿写真"></a><p class="detail-date">${escape(photoTimeLabel(p))}<br>${date(p.created_at)} 投稿${p.updated_at?` / ${date(p.updated_at)} 編集`:''}<br>投稿地点 ${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}</p><button type="button" class="secondary" data-focus-map>⌖ 地図でこの場所を見る</button><p class="detail-description">${escape(p.description)}</p>${lifecycleHTML(p)}<button class="quiet" data-group-feedback="${p.id}">まとまりが違うと報告する</button>${p.report_kind==='resolution'?'':photoVoteSection(p)}<div id="verification-summary" aria-live="polite">${verificationSummaryHTML(p)}</div><details class="verification-details"><summary>詳しい確認結果を見る</summary>${verificationDetailGroupsHTML(p)}<a class="secondary" href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${p.latitude},${p.longitude}" target="_blank" rel="noopener noreferrer">Googleで周辺のストリートビューを確認 ↗</a><p class="muted">外部サイトを開きます。撮影時期が現在と異なる場合や、画像が存在しない場合があります。</p></details><h2>同じ場所の投稿 <small>半径100m・${history.length}件</small></h2><p class="muted">撮影日時が新しい3件と、確認結果のある3件を撮影日時順に表示（重複除く）。日時不明・未来の写真は後方に表示</p>${historyHTML(preferred)}${others.length?`<details><summary>その他の過去投稿 ${others.length}件</summary>${historyHTML(others)}</details>`:''}`;
    if(!$('detail').open)$('detail').show();
    $('detail').scrollTop=0;
    if(!wasOpen||changed)panToPost(p);
  }catch(e){toast(e.message);}
}
// 右側の詳細パネルに隠れない位置（残りの地図領域の中央）へ投稿のピンを移動する
const isMobileLayout=()=>typeof matchMedia==='function'&&matchMedia('(max-width:800px)').matches;
// スマホでは地図が画面外にあることがあるので、見える位置までスクロールする
function scrollMapIntoView(){
  if(!isMobileLayout())return;
  const reduce=typeof matchMedia==='function'&&matchMedia('(prefers-reduced-motion:reduce)').matches;
  document.querySelector('.map-area').scrollIntoView({behavior:reduce?'auto':'smooth',block:'start'});
}
function panToPost(p){
  const zoom=16, target=[p.latitude,p.longitude];
  const covered=isMobileLayout()?0:($('detail').offsetWidth||0);
  if(!covered){map.setView(target,zoom);return;}
  map.setView(map.unproject(map.project(target,zoom).add([covered/2,0]),zoom),zoom);
}
$('detail').addEventListener('close', stopVoteLocation);
// 左の投稿一覧パネルは折りたためる（状態は端末に記憶する）
const FEED_KEY='disaster-map-feed-collapsed';
function setFeedCollapsed(collapsed,save=true){
  document.querySelector('main').classList.toggle('feed-collapsed',collapsed);
  const button=$('toggle-feed');
  button.textContent=collapsed?'›':'‹';
  button.setAttribute('aria-expanded',String(!collapsed));
  const label=collapsed?'投稿一覧を開く':'投稿一覧を折りたたむ';
  button.setAttribute('aria-label',label);button.title=label;
  if(save){try{localStorage.setItem(FEED_KEY,collapsed?'1':'0');}catch{/* 記憶できなくても切り替える */}}
  // 幅が変わるので、アニメーション後に地図の表示サイズを更新する
  setTimeout(()=>map.invalidateSize({pan:false}),250);
}
try{if(localStorage.getItem(FEED_KEY)==='1')setFeedCollapsed(true,false);}catch{/* 保存できない環境では展開したまま */}
$('toggle-feed').onclick=()=>setFeedCollapsed(!document.querySelector('main').classList.contains('feed-collapsed'));
$('detail-content').onclick = event => {
  const feedback=event.target.closest('[data-group-feedback]');
  if(feedback){void sendGroupFeedback(feedback.dataset.groupFeedback);return;}
  const focusMap = event.target.closest('[data-focus-map]');
  if (focusMap && activeDetailPost) {
    mapMovedByUser = true;
    // スマホでは詳細パネルが全画面で地図を隠すため、閉じて地図を見せる（ピンをタップすれば詳細に戻れる）
    if (isMobileLayout()) {
      $('detail').close();
      scrollMapIntoView();
    }
    panToPost(activeDetailPost);
    return;
  }
  const vote = event.target.closest('[data-photo-vote]');
  if (vote) {
    void submitPhotoVote(vote.dataset.photoVote, vote.closest('#photo-vote'), activeDetail);
    return;
  }
  const item = event.target.closest('[data-history]');
  if (item) showDetail(item.dataset.history, true);
};
//管理リンクと起動
$('refresh-detail').onclick=()=>{if($('detail-content').querySelector('.management-link')&&!confirm('管理リンクは再表示できません。保管済みの場合はOKを押して評価を更新してください。'))return;if(activeDetail)showDetail(activeDetail);};
let manager=null;
async function management(){
  const match=location.hash.match(/^#manage=([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/);
  if(!match)return;
  manager={id:match[1],token:match[2]};setFormError('manage-error');
  try{const {post}=await api(`/api/posts/${manager.id}`);$('edit-description').value=post.description;fillSynthidReview(post);await fillContextManagement(post);if($('detail').open)$('detail').close();if(!$('manage').open)$('manage').showModal();}catch(e){toast(e.message);}
}
$('manage-form').onsubmit=async e=>{e.preventDefault();setFormError('manage-error');try{await api(`/api/posts/${manager.id}`,{method:'PATCH',headers:{'Content-Type':'application/json',Authorization:`Bearer ${manager.token}`},body:JSON.stringify({description:$('edit-description').value})});toast('変更を保存しました。');$('manage').close();await refresh();}catch(e){setFormError('manage-error',e.message);toast(e.message);}};
$('delete-post').onclick=async()=>{if(!confirm('この投稿と写真を削除しますか？'))return;setFormError('manage-error');try{await api(`/api/posts/${manager.id}`,{method:'DELETE',headers:{'Content-Type':'application/json',Authorization:`Bearer ${manager.token}`}});$('manage').close();history.replaceState(null,'','/');await refresh();toast('投稿を削除しました。');}catch(e){setFormError('manage-error',e.message);toast(e.message);}};
window.addEventListener('hashchange',management);
window.addEventListener('pagehide',stopGPS);
window.addEventListener('pagehide',stopVoteLocation);
showCurrentLocation(true);

function lifecycleHTML(post) {
 const state=postLifecycle(post);
 const expiresText=state.expires_at?date(state.expires_at):'不明';
 // 自動非表示の意味が直感的に伝わるよう状態別に説明文を出し分ける
 const message=post.resolved_at
   ?'確認を記録した日時 '+date(post.resolved_at)
   :post.report_kind==='resolution'
     ?'元の投稿の管理者による確認前も、参考報告として時系列に残ります。'
     :state.status==='expired'
       ?'自動表示期間（'+expiresText+' まで）を過ぎたため、「過去の投稿」へ移動しました。時間経過による自動移動であり、現地の復旧を意味しません。'
       :'この投稿は '+expiresText+' まで「現在の投稿」に表示され、その後は自動で「過去の投稿」へ移動します（時間経過による自動移動であり、現地の復旧を意味しません）。';
 return '<section class="verification-block lifecycle-'+state.status+'"><strong>'+escape(lifecycleLabel(post))+'</strong><p>'+
 message+'</p>'+
 (post.resolution_post_id?'<button class="secondary" data-evidence-post="'+post.resolution_post_id+'">解消の根拠写真を見る</button>':'')+
 (post.related_post_id?'<button class="secondary" data-evidence-post="'+post.related_post_id+'">元の災害投稿を見る</button>':'')+'</section>';
}
$('detail-content').addEventListener('click',event=>{const button=event.target.closest('[data-evidence-post]');if(button)void showDetail(button.dataset.evidencePost);});
function fillRelatedPosts(){
 $('related-post').innerHTML=posts.filter(post=>post.report_kind!=='resolution').map(post=>'<option value="'+post.id+'">'+escape(date(post.created_at)+' '+post.description.slice(0,60))+'</option>').join('');
 $('related-post-field').hidden=$('report-kind').value!=='resolution';
}
$('report-kind').onchange=fillRelatedPosts;
async function sendGroupFeedback(id){
 const note=prompt('どの投稿のまとまりが違うか、修正希望を入力してください（500文字以内）。');
 if(!note?.trim())return;
 try{await api('/api/posts/'+id+'/group-feedback',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({note})});toast('修正希望を管理画面に記録しました。');}catch(error){toast(error.message);}
}
async function fillContextManagement(post){
 const ordinary=posts.filter(item=>item.report_kind!=='resolution');
 $('group-posts').innerHTML=ordinary.map(item=>'<label class="consent"><input type="checkbox" name="group-post" value="'+item.id+'" '+(item.id===post.id?'checked':'')+'>'+escape(date(item.created_at)+' '+item.description.slice(0,80))+'</label>').join('');
 $('group-links').value='';
 const context=await api('/api/posts/'+post.id+'/context',{headers:{Authorization:'Bearer '+manager.token}});
 $('group-feedback').innerHTML=context.feedback.length?context.feedback.map(item=>'<p>'+date(item.at)+' '+escape(item.note)+'</p>').join(''):'<p class="muted">修正希望はありません。</p>';
 $('resolution-candidates').innerHTML=posts.filter(item=>item.report_kind==='resolution'&&item.related_post_id===post.id).map(item=>'<article><img class="preview" src="'+item.image_url+'" alt="解消報告の写真"><p>'+date(item.created_at)+' '+escape(item.description)+'</p><button class="secondary" data-confirm-resolution="'+item.id+'">この写真の解消報告を確認して記録</button></article>').join('')||'<p class="muted">関連する解消報告はありません。</p>';
}
$('group-form').onsubmit=async event=>{
 event.preventDefault();
 setFormError('manage-error');
 const ids=[...document.querySelectorAll('[name="group-post"]:checked')].map(input=>input.value);
 const tokens={[manager.id]:manager.token};
 for(const line of $('group-links').value.split(/\r?\n/)){if(!line.trim())continue;const match=line.trim().match(/#manage=([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/);if(!match){setFormError('manage-error','管理リンクの形式を確認してください。');toast('管理リンクの形式を確認してください。');return;}tokens[match[1]]=match[2];}
 try{await api('/api/incident-groups',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids,tokens,action:$('group-action').value})});await refresh();toast('まとまりを保存しました。');}catch(error){setFormError('manage-error',error.message);toast(error.message);}
};
$('resolution-candidates').onclick=async event=>{
 const button=event.target.closest('[data-confirm-resolution]');if(!button)return;
 button.disabled=true;
 setFormError('manage-error');
 try{await api('/api/posts/'+manager.id+'/resolution',{method:'PUT',headers:{'Content-Type':'application/json',Authorization:'Bearer '+manager.token},body:JSON.stringify({resolution_id:button.dataset.confirmResolution})});await refresh();toast('解消の確認報告を記録しました。');}catch(error){setFormError('manage-error',error.message);toast(error.message);}finally{button.disabled=false;}
};

await refresh().catch(e=>toast(e.message));await management();
setInterval(async()=>{if(!document.hidden&&!composing){try{await refresh();}catch{/* Keep the last successful list during transient failures. */}}},15000);
