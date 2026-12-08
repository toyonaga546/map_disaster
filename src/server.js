import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import exifr from 'exifr';
import { inspectProvenance } from './provenance.js';
import { captureMetadata } from './photo-metadata.js';
import { assessPhotoLocation, comparePhotoFreshness } from '../public/photo-evidence.js';
import { distance, validPoint, gpsResult, priority, voterLocationResult } from './domain.js';
import { analyzePost } from './analysis.js';
import { assessHazard, unavailableHazard } from './hazard.js';
import { fetchStreetView, streetviewVariants, HEADINGS } from './streetview.js';
import { createPostStore } from './post-store.js';
import { createImageStore, localImageStore } from './image-store.js';

export function parseAllowedOrigins(env = process.env, headers = {}) {
  // カンマや空白区切りで複数オリジンを受け付け、末尾スラッシュを取り除いて正規化する
  const normalize = value => String(value || '').trim().replace(/\/+$/, '');
  const list = [env.APP_ORIGIN, env.APP_ALLOWED_ORIGINS]
    .flatMap(raw => String(raw || '').split(/[\s,]+/))
    .map(normalize)
    .filter(Boolean);
  if (list.length) return new Set(list);
  // 未設定時はリバースプロキシのヘッダーも含めて同一オリジンを組み立てる
  const host = String(headers['x-forwarded-host'] || headers.host || '').split(',')[0].trim();
  const proto = String(headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  return host ? new Set([`${proto}://${host}`]) : new Set();
}

const root = fileURLToPath(new URL('../', import.meta.url));
export async function createApp(directory = path.join(root, 'data'), injectedStore, injectedImages, fetchView = fetchStreetView, { deferAnalysis = false, clock = Date.now } = {}) {
  const store = injectedStore || await createPostStore(directory);
  let images;
  const hash = token => createHash('sha256').update(token).digest();
  // Only expire old jobs: other servers may be processing recent posts.
  try {
    images=injectedImages||await createImageStore(directory);
    await images.check();
    for (const p of await store.list()) if (p.ai.status === 'pending' && Date.now()-Date.parse(p.created_at)>120000) {
      await store.patch(p.id,{ai:{status:'unavailable',result:'unknown',reason:'検証の待機時間を超過しました。'}});
    }
  } catch (error) { await store.close(); if(images)await images.close(); throw error; }
  const legacyImages=localImageStore(directory);
  const imageStoreFor=post=>{
    if(!post.image_storage||post.image_storage==='local')return images.driver==='local'?images:legacyImages;
    if(post.image_storage===images.driver)return images;
    throw new Error('投稿写真に対応するストレージが設定されていません。');
  };
  // Idempotent: only a post still waiting for analysis is processed.
  async function runAnalysis(id) {
    const lease = {id:randomUUID(),until:clock()+120000};
    const post = await store.patch(id,{analysis_lease:lease}, current =>
      (current.ai?.status === 'pending' || current.hazard?.status === 'pending') &&
      (!current.analysis_lease || current.analysis_lease.until <= clock()));
    if (!post) return null;
    try {
      const row = await store.get(id);
      if (!row) return null;
      const [ai] = await Promise.all([
        row.post.ai?.status === 'pending'
          ? analyzePost({store,imageStoreFor,post:row.post,consent:row.private?.ai_consent === true}).then(async result => {
            await store.patch(id,{ai:result}, current => current.analysis_lease?.id === lease.id && current.ai?.status === 'pending');
            return result;
          }) : null,
        queueHazard(row.post, () => imageStoreFor(row.post).read(id))
      ]);
      return ai;
    } finally {
      await store.patch(id,{analysis_lease:null}, current => current.analysis_lease?.id === lease.id);
    }
  }

  const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
  const publicPost = post => { const {group_feedback,group_feedback_revision,...safe}=post; return {...safe,photo_location:assessPhotoLocation(post)}; };
  function queueHazard(post, loadPhoto) {
    if (post.hazard?.status !== 'pending') return Promise.resolve();
    return Promise.resolve().then(loadPhoto)
      .then(photo => assessHazard(post.description, photo))
      .catch(() => unavailableHazard)
      .then(hazard => store.patch(post.id, { hazard }, current => current.hazard?.request_id === post.hazard.request_id))
      .catch(() => console.error('被災状況の解析結果を保存できませんでした。'));
  }
  const pendingHazard = () => process.env.OPENAI_API_KEY
    ? { status:'pending', request_id:randomUUID(), started_at:new Date().toISOString() }
    : unavailableHazard;
  async function limitRequest(action, subject, count, windowMs) {
    const key = hash(action + ':' + subject).toString('hex');
    const result = await store.consumeRateLimit(key,count,windowMs,clock());
    if (!result.allowed) {
      throw Object.assign(new Error('送信が続いています。' + result.retry_after + '秒後に再試行してください。'),
        {status:429,retryAfter:result.retry_after});
    }
  }
  function requestSubject(req) {
    const client = req.headers['x-client-id'];
    if (typeof client === 'string' && /^[a-f0-9]{64}$/.test(client)) return {id:'browser:' + client,browser:true};
    return {id:'network:' + (req.ip || req.socket?.remoteAddress || 'unknown'),browser:false};
  }
  const fail = (status, message) => Object.assign(new Error(message), { status });
  function authorize(row,token) {
    const digest=row.private?.token_hash;
    if(typeof token!=='string'||typeof digest!=='string'||! /^[a-f0-9]{64}$/.test(digest)||!timingSafeEqual(hash(token),Buffer.from(digest,'hex'))) throw fail(403,'対象の投稿すべての管理リンクが必要です。');
  }
  async function body(req) {
    const chunks = []; let size = 0;
    // Cloud Functionsの10MBリクエスト上限に収めるためJSON全体は9MB以下に制限する
    for await (const chunk of Buffer.isBuffer(req.rawBody) ? [req.rawBody] : req) { size += chunk.length; if(size > 9_000_000) throw fail(413,'送信データが大きすぎます。写真は6MB以下にしてください。'); chunks.push(chunk); }
    try { return JSON.parse(Buffer.concat(chunks)); } catch { throw fail(400,'JSON形式が不正です。'); }
  }
  const handler = async (req, res) => {
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Permissions-Policy','geolocation=(self), camera=(self)');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://tile.openstreetmap.org; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!['GET','HEAD'].includes(req.method)) {
        const allowed = parseAllowedOrigins(process.env, req.headers);
        const origin = String(req.headers.origin || '').replace(/\/+$/, '');
        if (origin && !allowed.has(origin)) throw fail(403,'送信元が許可されていません。');
        if (!String(req.headers['content-type']).startsWith('application/json')) throw fail(415,'JSONを送信してください。');
      }
      if (url.pathname === '/api/posts' && req.method === 'GET') return json(res,200,(await store.list()).sort(comparePhotoFreshness).map(publicPost));
      if(url.pathname==='/api/incident-groups' && req.method==='PUT') {
        const input=await body(req);
        if(!input||!Array.isArray(input.ids)||input.ids.length<1||input.ids.length>30||new Set(input.ids).size!==input.ids.length||input.ids.some(id=>typeof id!=='string'||! /^[a-f0-9-]{36}$/.test(id))||!['merge','split','reset'].includes(input.action)||(input.action==='merge'&&input.ids.length<2)) throw fail(400,'対象の投稿と操作を確認してください。');
        await store.regroup(input.ids,input.action==='reset'?null:randomUUID(),rows=>{
          for(const row of rows){if(!row)throw fail(404,'投稿が見つかりません。');authorize(row,input.tokens?.[row.post.id]);if(row.post.report_kind==='resolution')throw fail(400,'解消報告は元の投稿に関連付けます。');}
          if(input.action!=='reset'&&new Set(rows.map(row=>row.post.hazard?.category||'unknown')).size>1)throw fail(400,'同じ災害の種類を選んでください。');
        });
        return json(res,200,{saved:true});
      }
      const contextMatch=url.pathname.match(/^\/api\/posts\/([a-f0-9-]{36})\/(context|group-feedback|resolution)$/);
      if(contextMatch) {
        const row=await store.get(contextMatch[1]);if(!row)throw fail(404,'投稿が見つかりません。');
        const operation=contextMatch[2];
        if(operation==='group-feedback'&&req.method==='POST') {
          const input=await body(req);
          if(typeof input?.note!=='string'||!input.note.trim()||input.note.length>500)throw fail(400,'修正希望を500文字以内で入力してください。');
          await limitRequest('group-feedback',requestSubject(req).id,5,60000);
          for(let attempt=0;attempt<5;attempt++) {
            const current=await store.get(row.post.id);if(!current)throw fail(404,'投稿が見つかりません。');
            const revision=current.post.group_feedback_revision||0;
            const saved=await store.patch(row.post.id,{group_feedback_revision:revision+1,group_feedback:[...(current.post.group_feedback||[]),{note:input.note.trim(),at:new Date(clock()).toISOString()}].slice(-10)},post=>(post.group_feedback_revision||0)===revision);
            if(saved)return json(res,200,{saved:true});
          }
          throw fail(409,'もう一度送信してください。');
        }
        authorize(row,String(req.headers.authorization||'').replace(/^Bearer /,''));
        if(operation==='context'&&req.method==='GET')return json(res,200,{feedback:row.post.group_feedback||[]});
        if(operation==='resolution'&&req.method==='PUT') {
          const input=await body(req),evidence=typeof input?.resolution_id==='string'?await store.get(input.resolution_id):null;
          if(row.post.report_kind==='resolution'||evidence?.post.report_kind!=='resolution'||evidence.post.related_post_id!==row.post.id)throw fail(400,'この投稿に関連する解消報告を選んでください。');
          const saved=await store.patch(row.post.id,{resolved_at:new Date(clock()).toISOString(),resolution_post_id:evidence.post.id});
          if(!saved)throw fail(404,'投稿が見つかりません。');return json(res,200,publicPost(saved));
        }
        throw fail(405,'対応していない操作です。');
      }
      if (url.pathname === '/api/posts' && req.method === 'POST') {
        const input = await body(req);
        if (!validPoint(input) || typeof input.description !== 'string' || !input.description.trim() || input.description.length > 2000) throw fail(400,'場所と1〜2000文字の説明文が必要です。');
        if (!Array.isArray(input.samples) || input.samples.length > 120) throw fail(400,'GPSデータが不正です。');
        if (input.client_now !== undefined && !Number.isFinite(input.client_now)) throw fail(400,'GPSデータが不正です。');
        if(input.report_kind!==undefined&&!['situation','resolution'].includes(input.report_kind))throw fail(400,'投稿の種類が不正です。');
        if(input.report_kind==='resolution') {
          const related=typeof input.related_post_id==='string'?await store.get(input.related_post_id):null;
          if(!related||related.post.report_kind==='resolution'||distance(input,related.post)>500)throw fail(400,'500m以内の元の災害投稿を選んでください。');
        }
        const now = Date.now();
        const samples = input.samples;
        if (samples.some(s => !validPoint(s) || !Number.isFinite(s.accuracy) || s.accuracy < 0 || !Number.isFinite(s.recorded_at))) throw fail(400,'GPSデータが不正です。');
        if (samples.length && Math.max(...samples.map(s=>s.recorded_at))-Math.min(...samples.map(s=>s.recorded_at)) > 31000) throw fail(400,'GPS取得は30秒以内です。');
        // 端末時計のズレで投稿自体を拒否しないよう送信時刻基準で直近測位だけ評価対象にする
        const clockBase = Number.isFinite(input.client_now) ? input.client_now : now;
        const gpsSamples = samples.filter(s => Math.abs(clockBase - s.recorded_at) <= 120000);
        if (typeof input.image !== 'string' || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(input.image)) throw fail(400,'JPEG・PNG・WebP写真を選択してください。');

        const raw = Buffer.from(input.image.split(',')[1], 'base64');
        // Base64化してもCloud Functionsの上限内に収まるよう写真本体は6MB以下にする
        if (!raw.length || raw.length > 6_000_000) throw fail(413,'写真は6MB以下にしてください。');
        let processed;
        let mimeType;
        try {
          const image = sharp(raw,{ limitInputPixels:40000000 });
          const format = (await image.metadata()).format;
          if (!['jpeg','png','webp'].includes(format)) throw new Error('format');
          mimeType = 'image/' + format;
          processed = await image.rotate().resize({ width:1600,height:1600,fit:'inside',withoutEnlargement:true }).jpeg({quality:82}).toBuffer();
        }
        catch { throw fail(400,'写真を読み込めません。別の写真を選んでください。'); }
        const provenance = await inspectProvenance(raw, mimeType);
        let metadata = { status:'確認できない', warnings:[] };
        try {
          const exif = await exifr.parse(raw, {pick:['DateTimeOriginal','OffsetTimeOriginal','Make','Model','Software','latitude','longitude'],reviveValues:false});
          if (exif) {
            const capture = captureMetadata(exif);
            const taken = capture.taken_at;
            const warnings = [];
            // 下の2つの文言は public/verification-summary.js が総評の判定に使うため、変更時は合わせて直す
            if (taken && Date.parse(taken)>now) warnings.push('撮影日時が投稿日時より未来です。EXIFのタイムゾーンは不明な場合があります。');
            if (exif.Software) warnings.push('編集ソフトの情報があります。悪意ある改ざんを示すものではありません。');
            if (validPoint(exif) && distance(input,exif)>1000) warnings.push('写真の位置情報と投稿場所が1km以上離れています。');
            // 警告の有無に応じて読み取り状態を示す文言を分ける
            metadata = { status: warnings.length ? '読み取り済み（確認事項あり）' : '読み取り済み', ...capture, camera:[exif.Make,exif.Model].filter(Boolean).join(' '), software:String(exif.Software || '').slice(0,200), location:validPoint(exif)?'記録あり（正確な座標は非公開）':'確認できない', warnings };
          }
        } catch { /* Metadata absence must not prevent posting. */ }
        const id = randomUUID(), token = randomBytes(32).toString('base64url');
        // Only the post location is sent to Google; a failure must not block posting.
        let view = await Promise.resolve().then(()=>fetchView({latitude:input.latitude,longitude:input.longitude})).catch(()=>null);
        if (!view?.info) view = { info:{status:'unavailable',reason:'ストリートビュー画像を取得できませんでした。'}, images:null };
        await images.save(id,processed);
        let streetview = view.info;
        if (view.images?.length) {
          try {
            for (const {heading,bytes} of view.images) await images.save(id,bytes,`streetview-${heading}`);
            streetview = { ...streetview, images: view.images.map(({heading})=>({heading,image_url:`/images/${id}.streetview-${heading}.jpg`})) };
          } catch {
            await Promise.all(HEADINGS.map(h=>images.delete(id,`streetview-${h}`).catch(()=>{})));
            view = { info:null, images:null }; streetview = { status:'unavailable', reason:'ストリートビュー画像を保存できませんでした。' };
          }
        }
        const post = { id, latitude:input.latitude, longitude:input.longitude, description:input.description.trim(), created_at:new Date().toISOString(), image_url:`/images/${id}.jpg`, image_storage:images.driver, gps:gpsResult(input,gpsSamples), metadata, provenance, streetview, ai:{status:'pending',result:'unknown',reason:'未検証・解析待ち'} };
        if(input.report_kind==='resolution'){post.report_kind='resolution';post.related_post_id=input.related_post_id;}
        if (input.hazard_consent === true && post.report_kind!=='resolution') post.hazard = pendingHazard();
        try { await store.create(post,{token_hash:hash(token).toString('hex'),gps_samples:gpsSamples,ai_consent:input.ai_consent===true}); }
        catch (e) {
          await images.delete(id).catch(()=>console.error('投稿失敗後の写真の削除に失敗しました。'));
          await Promise.all(streetviewVariants(streetview).map(v=>images.delete(id,v))).catch(()=>console.error('投稿失敗後のストリートビュー画像の削除に失敗しました。'));
          throw e;
        }
        json(res,201,{ post:publicPost(post), management_token:token });
        // Serverless hosts stop background work after the response, so a trigger calls runAnalysis (AI comparison and hazard) instead.
        if (!deferAnalysis) void runAnalysis(id).catch(()=>console.error('AI結果の保存に失敗しました。'));
        return;
      }
      const synthidMatch = url.pathname.match(/^\/api\/posts\/([a-f0-9-]{36})\/synthid-review$/);
      if (synthidMatch && req.method === 'PUT') {
        const row = await store.get(synthidMatch[1]);
        if (!row) throw fail(404, '投稿が見つかりません。');
        const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
        const tokenHash = row.private?.token_hash;
        if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash) ||
            !timingSafeEqual(hash(token), Buffer.from(tokenHash, 'hex'))) throw fail(403, '管理リンクが無効です。');
        const input = await body(req);
        if (!input || input.confirmed !== true ||
            !['detected','not_detected','inconclusive'].includes(input.result) ||
            !['detector','gemini'].includes(input.tool) ||
            !['original','published'].includes(input.image_source) ||
            typeof input.note !== 'string' || !input.note.trim() || input.note.length > 1000) {
          throw fail(400, '公式ツール、確認画像、結果、1000文字以内の確認内容と確認チェックが必要です。');
        }
        const synthid_review = {method:'manual',reviewer:'post_owner',result:input.result,
          tool:input.tool,image_source:input.image_source,note:input.note.trim(),recorded_at:new Date().toISOString()};
        const updated = await store.patch(row.post.id, {synthid_review});
        if (!updated) throw fail(404, '投稿が見つかりません。');
        return json(res, 200, synthid_review);
      }

      const locationMatch = url.pathname.match(/^\/api\/posts\/([a-f0-9-]{36})\/vote-location$/);
      if (locationMatch && req.method === 'POST') {
        const row = await store.get(locationMatch[1]);
        if (!row) throw fail(404, '投稿が見つかりません。');
        const input = await body(req);
        const subject = requestSubject(req);
        await limitRequest('location-network',req.ip || req.socket?.remoteAddress || 'unknown',2000,60000);
        if (subject.browser) await limitRequest('location',subject.id,40,60000);
        return json(res, 200, voterLocationResult(row.post, input?.samples));
      }
      const voteMatch = url.pathname.match(/^\/api\/posts\/([a-f0-9-]{36})\/vote$/);
      if (voteMatch && req.method === 'PUT') {
        const input = await body(req);
        if (!input || !['genuine', 'false'].includes(input.choice) ||
            typeof input.voter !== 'string' || !/^[a-f0-9]{64}$/.test(input.voter)) {
          throw fail(400, '投票データが不正です。');
        }
        const id = voteMatch[1];
        const row = await store.get(id);
        if (!row) throw fail(404, '投稿が見つかりません。');
        const location = voterLocationResult(row.post, input.samples);
        if (location.status !== 'verified') throw fail(403, location.reason);
        await limitRequest('vote-network',req.ip || req.socket?.remoteAddress || 'unknown',300,60000);
        await limitRequest('vote','browser:' + input.voter,5,60000);
        const totals = await store.vote(id, hash(id + ':' + input.voter).toString('hex'), input.choice, true, new Date(clock()).toISOString());
        if (!totals) throw fail(404, '投稿が見つかりません。');
        return json(res, 200, totals);
      }
      const match = url.pathname.match(/^\/api\/posts\/([a-f0-9-]{36})$/);
      if (match) {
        const row = await store.get(match[1]);
        if (!row) throw fail(404,'投稿が見つかりません。');
        const post = row.post;
        if (req.method === 'GET') {
          const history = (await store.list()).filter(p=>distance(post,p)<=100).sort(comparePhotoFreshness);
          return json(res,200,{ post:publicPost(post), history:history.map(publicPost), priority:priority(history).map(p=>p.id) });
        }
        if (!['PATCH','DELETE'].includes(req.method)) throw fail(405,'対応していない操作です。');
        const token = String(req.headers.authorization || '').replace(/^Bearer /,'');
        const tokenHash=row.private?.token_hash;
        if (typeof tokenHash!=='string' || !/^[a-f0-9]{64}$/.test(tokenHash) || !timingSafeEqual(hash(token),Buffer.from(tokenHash,'hex'))) throw fail(403,'管理リンクが無効です。');
        if (req.method === 'DELETE') {
          // Storage and Firestore are separate services. Do not report success
          // if image deletion fails; retaining the post allows a retry.
          await imageStoreFor(post).delete(post.id);
          for (const variant of streetviewVariants(post.streetview)) await imageStoreFor(post).delete(post.id,variant);
          await store.delete(post.id);
          return json(res,200,{deleted:true});
        }
        const input = await body(req);
        if (typeof input.description !== 'string' || !input.description.trim() || input.description.length>2000) throw fail(400,'説明文は1〜2000文字です。');
        await limitRequest('edit-analysis',post.id,5,60000);
        const changes = {description:input.description.trim(),updated_at:new Date().toISOString()};
        if (post.hazard) changes.hazard = pendingHazard();
        const updated=await store.patch(post.id,changes);
        if (!updated) throw fail(404,'投稿が見つかりません。');
        // Serverless hosts stop background work after the response, so wait for the result there.
        const hazardJob = queueHazard(updated, () => imageStoreFor(updated).read(updated.id));
        if (deferAnalysis) await hazardJob;
        return json(res,200,publicPost(updated));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw fail(405,'対応していない操作です。');
      const image = url.pathname.match(/^\/images\/([a-f0-9-]{36})(?:\.(streetview(?:-(?:0|90|180|270))?))?\.jpg$/);
      if(image){
        const variant=image[2]||'photo';
        const row=await store.get(image[1]);
        if(!row||(variant!=='photo'&&!streetviewVariants(row.post.streetview).includes(variant)))throw fail(404,'写真が見つかりません。');
        let content;
        try{content=await imageStoreFor(row.post).read(image[1],variant);}
        catch(error){if(error.code==='ENOENT'||error.code===404)throw fail(404,'写真が見つかりません。');throw error;}
        res.writeHead(200,{'Content-Type':'image/jpeg'});res.end(req.method==='HEAD'?undefined:content);return;
      }
      const staticFiles = { '/':'public/index.html', '/app.js':'public/app.js', '/photo-evidence.js':'public/photo-evidence.js', '/lifecycle.js':'public/lifecycle.js', '/incidents.js':'public/incidents.js', '/verification-summary.js':'public/verification-summary.js', '/vote-policy.js':'public/vote-policy.js', '/style.css':'public/style.css', '/vendor/leaflet.js':'node_modules/leaflet/dist/leaflet.js', '/vendor/leaflet.css':'node_modules/leaflet/dist/leaflet.css' };
      const file = staticFiles[url.pathname] ? path.join(root,staticFiles[url.pathname]) : null;
      if (!file) throw fail(404,'見つかりません。');
      const content = await readFile(file).catch(()=>{throw fail(404,'見つかりません。');});
      const types={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.jpg':'image/jpeg'};
      res.writeHead(200,{'Content-Type':types[path.extname(file)]}); res.end(req.method==='HEAD'?undefined:content);
    } catch (e) {
      // ボディ読取を途中で打ち切った場合に接続再利用で壊れないよう明示的に閉じる
      if (!res.headersSent) {
        if (e.status === 413) res.setHeader('Connection', 'close');
        if (e.retryAfter) res.setHeader('Retry-After',String(e.retryAfter));
        json(res,e.status || 500,{error:e.status?e.message:'サーバー処理に失敗しました。'});
      } else res.end();
    }
  };
  return {server:http.createServer(handler),handler,db:store.db,store,images,runAnalysis};
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {server} = await createApp();
  const port = Number(process.env.PORT || 3000);
  server.listen(port,process.env.HOST || '127.0.0.1',()=>console.log(`Local: http://localhost:${port}\nDatabase: ${process.env.DB_DRIVER || 'sqlite'}\nImages: ${process.env.STORAGE_DRIVER || 'local'}`));
}
