import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';

function tallyVote(totals, previous, choice, verified = false, previousVerified = false) {
  const next = { genuine: 0, false: 0, ...totals };
  if (previous) next[previous]--;
  next[choice]++;
  if (verified || previousVerified || next.verified_genuine !== undefined) {
    next.verified_genuine ??= 0;
    next.verified_false ??= 0;
    if (previousVerified) next['verified_' + previous]--;
    if (verified) next['verified_' + choice]++;
  }
  return next;
}

function voteActivity(ballots) {
  const buckets = new Map();
  for (const ballot of ballots) {
    if (!ballot.answered_at) continue;
    const at = ballot.answered_at;
    const entry = buckets.get(at) || {at,genuine:0,false:0,verified_genuine:0,verified_false:0};
    entry[ballot.choice]++;
    if (ballot.location_verified) entry['verified_' + ballot.choice]++;
    buckets.set(at,entry);
  }
  return [...buckets.values()].sort((a,b) => b.at.localeCompare(a.at));
}

function rateDecision(times, limit, windowMs, now) {
  const active = times.filter(time => time > now-windowMs);
  if (active.length >= limit) {
    return {allowed:false,retry_after:Math.max(1,Math.ceil((active[0]+windowMs-now)/1000)),times:active};
  }
  return {allowed:true,retry_after:0,times:[...active,now]};
}

// Keep the public API separate from private GPS records and token hashes.
export async function createSqliteStore(directory) {
  await mkdir(directory,{recursive:true,mode:0o700});
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(directory, 'posts.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS posts (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, payload TEXT NOT NULL, gps_private TEXT NOT NULL, ai_consent INTEGER NOT NULL DEFAULT 0)');
  if (!db.prepare('PRAGMA table_info(posts)').all().some(c=>c.name==='ai_consent')) db.exec('ALTER TABLE posts ADD COLUMN ai_consent INTEGER NOT NULL DEFAULT 0');
  db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS photo_votes (post_id TEXT NOT NULL, voter_hash TEXT NOT NULL, choice TEXT NOT NULL, PRIMARY KEY (post_id, voter_hash))');
  if (!db.prepare('PRAGMA table_info(photo_votes)').all().some(column => column.name === 'location_verified')) {
    db.exec('ALTER TABLE photo_votes ADD COLUMN location_verified INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare('PRAGMA table_info(photo_votes)').all().some(column => column.name === 'answered_at')) {
    db.exec('ALTER TABLE photo_votes ADD COLUMN answered_at TEXT');
  }
  db.exec('CREATE TABLE IF NOT EXISTS request_limits (key TEXT PRIMARY KEY, times TEXT NOT NULL)');
  function transaction(write) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    db,
    async list() { return db.prepare('SELECT payload FROM posts').all().map(r=>JSON.parse(r.payload)); },
    async listConsenting() { return db.prepare('SELECT payload FROM posts WHERE ai_consent=1').all().map(r=>JSON.parse(r.payload)); },
    async get(id) { const row=db.prepare('SELECT * FROM posts WHERE id=?').get(id); return row ? {post:JSON.parse(row.payload),private:{token_hash:row.token_hash,gps_samples:JSON.parse(row.gps_private),ai_consent:!!row.ai_consent}} : null; },
    async create(post, privateData) { db.prepare('INSERT INTO posts (id,token_hash,payload,gps_private,ai_consent) VALUES (?,?,?,?,?)').run(post.id,privateData.token_hash,JSON.stringify(post),JSON.stringify(privateData.gps_samples),privateData.ai_consent?1:0); },
    async patch(id, fields, matches = () => true) {
      return transaction(() => {
        const row = db.prepare('SELECT payload FROM posts WHERE id=?').get(id);
        if (!row) return null;
        const current = JSON.parse(row.payload);
        if (!matches(current)) return null;
        const post = { ...current, ...fields };
        db.prepare('UPDATE posts SET payload=? WHERE id=?').run(JSON.stringify(post), id);
        return post;
      });
    },
    async regroup(ids, group, authorize) {
      return transaction(()=>{
        const rows=ids.map(id=>{const row=db.prepare('SELECT * FROM posts WHERE id=?').get(id);return row?{post:JSON.parse(row.payload),private:{token_hash:row.token_hash}}:null;});
        authorize(rows);
        for(const row of rows) db.prepare('UPDATE posts SET payload=? WHERE id=?').run(JSON.stringify({...row.post,incident_group:group}),row.post.id);
      });
    },
    async vote(id, voterHash, choice, verified = false, answeredAt = null) {
      return transaction(() => {
        const row = db.prepare('SELECT payload FROM posts WHERE id=?').get(id);
        if (!row) return null;
        const post = JSON.parse(row.payload);
        const previous = db.prepare('SELECT choice,location_verified FROM photo_votes WHERE post_id=? AND voter_hash=?').get(id, voterHash);
        post.photo_votes = tallyVote(post.photo_votes, previous?.choice, choice, verified, !!previous?.location_verified);
        db.prepare('INSERT INTO photo_votes (post_id,voter_hash,choice,location_verified,answered_at) VALUES (?,?,?,?,?) ON CONFLICT(post_id,voter_hash) DO UPDATE SET choice=excluded.choice,location_verified=excluded.location_verified,answered_at=excluded.answered_at').run(id, voterHash, choice, verified ? 1 : 0, answeredAt);
        if (answeredAt || post.photo_votes.activity) {
          post.photo_votes.activity = voteActivity(db.prepare('SELECT choice,location_verified,answered_at FROM photo_votes WHERE post_id=?').all(id));
        }
        db.prepare('UPDATE posts SET payload=? WHERE id=?').run(JSON.stringify(post), id);
        return post.photo_votes;
      });
    },
    async consumeRateLimit(key, limit, windowMs, now = Date.now()) {
      return transaction(() => {
        const row = db.prepare('SELECT times FROM request_limits WHERE key=?').get(key);
        const result = rateDecision(row ? JSON.parse(row.times) : [],limit,windowMs,now);
        if (result.allowed) db.prepare('INSERT INTO request_limits VALUES (?,?) ON CONFLICT(key) DO UPDATE SET times=excluded.times').run(key,JSON.stringify(result.times));
        return {allowed:result.allowed,retry_after:result.retry_after};
      });
    },
    async delete(id) {
      transaction(() => {
        db.prepare('DELETE FROM photo_votes WHERE post_id=?').run(id);
        db.prepare('DELETE FROM posts WHERE id=?').run(id);
      });
    },
    async close() { db.close(); }
  };
}

export function firestoreStore(db, close=async()=>{}) {
  const posts=db.collection('posts'), privatePosts=db.collection('postPrivate');
  return {
    async check() { await posts.limit(1).get(); },
    async list() { return (await posts.get()).docs.map(doc=>doc.data()); },
    async listConsenting() {
      const consented=(await privatePosts.where('ai_consent','==',true).get()).docs;
      if (!consented.length) return [];
      const snapshots=await db.getAll(...consented.map(doc=>posts.doc(doc.id)));
      return snapshots.filter(doc=>doc.exists).map(doc=>doc.data());
    },
    async get(id) {
      const [post,privateData]=await db.getAll(posts.doc(id),privatePosts.doc(id));
      return post.exists ? {post:post.data(),private:privateData.exists?privateData.data():null} : null;
    },
    async create(post,privateData) {
      const batch=db.batch();
      batch.create(posts.doc(post.id),post);
      batch.create(privatePosts.doc(post.id),privateData);
      await batch.commit();
    },
    async patch(id,fields,matches = () => true) {
      return db.runTransaction(async transaction=>{
        const ref=posts.doc(id), snapshot=await transaction.get(ref);
        if (!snapshot.exists) return null;
        const current=snapshot.data();
        if (!matches(current)) return null;
        transaction.update(ref,fields);
        return {...current,...fields};
      });
    },
    async regroup(ids, group, authorize) {
      return db.runTransaction(async transaction=>{
        const rows=await Promise.all(ids.map(async id=>{
          const [post,secret]=await Promise.all([transaction.get(posts.doc(id)),transaction.get(privatePosts.doc(id))]);
          return post.exists && secret.exists?{post:post.data(),private:secret.data()}:null;
        }));
        authorize(rows);
        for(const row of rows) transaction.update(posts.doc(row.post.id),{incident_group:group});
      });
    },
    async vote(id, voterHash, choice, verified = false, answeredAt = null) {
      return db.runTransaction(async transaction => {
        const postRef = posts.doc(id), privateRef = privatePosts.doc(id);
        const [post, privateData] = await Promise.all([transaction.get(postRef), transaction.get(privateRef)]);
        if (!post.exists || !privateData.exists) return null;
        const ballots = privateData.data().photo_ballots || {};
        const previous = ballots[voterHash];
        const previousChoice = typeof previous === 'string' ? previous : previous?.choice;
        const photo_votes = tallyVote(post.data().photo_votes, previousChoice, choice, verified, previous?.location_verified === true);
        const ballot = answeredAt ? {choice,location_verified:verified,answered_at:answeredAt} :
          verified ? {choice,location_verified:true} : choice;
        const nextBallots = {...ballots,[voterHash]:ballot};
        if (answeredAt || photo_votes.activity) photo_votes.activity = voteActivity(Object.values(nextBallots));
        transaction.update(privateRef, { photo_ballots:nextBallots });
        transaction.update(postRef, { photo_votes });
        return photo_votes;
      });
    },
    async consumeRateLimit(key, limit, windowMs, now = Date.now()) {
      return db.runTransaction(async transaction => {
        const ref = db.collection('requestLimits').doc(key);
        const row = await transaction.get(ref);
        const result = rateDecision(row.exists ? row.data().times : [],limit,windowMs,now);
        const value = {times:result.times};
        if (result.allowed) {
          if (row.exists) transaction.update(ref,value);
          else transaction.create(ref,value);
        }
        return {allowed:result.allowed,retry_after:result.retry_after};
      });
    },
    async delete(id) {
      const batch=db.batch();batch.delete(posts.doc(id));batch.delete(privatePosts.doc(id));await batch.commit();
    },
    close
  };
}

export async function createFirestoreStore() {
  const projectId=process.env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new Error('FIREBASE_PROJECT_IDを設定してください。');
  const {initializeApp,applicationDefault,deleteApp}=await import('firebase-admin/app');
  const {getFirestore}=await import('firebase-admin/firestore');
  const options={projectId};
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    options.credential=applicationDefault();
    // Validate before constructing Firestore's gRPC client so missing ADC is
    // reported by the caller rather than a background client rejection.
    await options.credential.getAccessToken();
  }
  const app=initializeApp(options,`disaster-map-${randomUUID()}`);
  const db=getFirestore(app);
  return firestoreStore(db,async()=>{await db.terminate();await deleteApp(app);});
}

export async function createPostStore(directory) {
  const driver=process.env.DB_DRIVER || 'sqlite';
  if(driver==='sqlite') return createSqliteStore(directory);
  if(driver==='firestore') return createFirestoreStore();
  throw new Error('DB_DRIVERはsqliteまたはfirestoreを指定してください。');
}
