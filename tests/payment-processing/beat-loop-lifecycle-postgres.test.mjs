import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, symlink, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createPythonChildEnvironment, resolvePythonRuntime } from '../../scripts/testing/python-runtime-env.mjs';
import { startDisposablePostgres, loadDatabaseSubject } from './helpers-database-postgres.mjs';

// Real orchestration, PostgreSQL, transactions and codecs; renderer/storage/social
// ports use fixtures. No app database, live payments or public posts are touched.
test('Beat Money Loop lifecycle on a disposable PostgreSQL database', { timeout: 120000 }, async t => {
  const pg = await startDisposablePostgres();
  const root = await mkdtemp(path.join(tmpdir(), 'beat-loop-lifecycle-'));
  const previous = { fetch: globalThis.fetch, admin: process.env.ADMIN_EMAIL,
    base: process.env.PUBLIC_BASE_URL, duration: process.env.BEAT_DURATION_SECONDS };
  t.after(async () => {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of [['ADMIN_EMAIL', previous.admin], ['PUBLIC_BASE_URL', previous.base], ['BEAT_DURATION_SECONDS', previous.duration]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    delete globalThis.__beatLoopFixture;
    await pg.stop(); await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(root, 'schema'));
  await symlink(path.resolve('node_modules'), path.join(root, 'node_modules'));
  await writeFile(path.join(root, 'schema/schema.ts'), (await readFile('shared/schema.ts', 'utf8')).replace('export * from "./readiness-schema";', ''));
  await writeFile(path.join(root, 'drizzle.json'), JSON.stringify({ dialect: 'postgresql', schema: path.join(root, 'schema/schema.ts'), out: path.join(root, 'generated') }));
  const schemaGeneration = execFileSync(process.execPath, ['node_modules/drizzle-kit/bin.cjs', 'generate', `--config=${path.join(root, 'drizzle.json')}`], {
    env: { PATH: process.env.PATH, HOME: root }, stdio: 'pipe', timeout: 45000,
  });
  const generatedFiles = (await readdir(path.join(root, 'generated'))).filter(f => f.endsWith('.sql')).sort();
  assert(generatedFiles.length > 0, `Drizzle produced no SQL despite exit zero: ${String(schemaGeneration).slice(-1200)}`);
  for (const file of generatedFiles) {
    await pg.pool.query(await readFile(path.join(root, 'generated', file), 'utf8'));
  }
  // The current-schema baseline includes the MaxCore registry and room tables
  // from 0100/0101; replay those separately in their migration-specific tests.
  for (const file of (await readdir('migrations')).filter(f =>
    /^\d+.*\.sql$/.test(f) && Number(f.split('_')[0]) >= 20
    && f !== '0100_maxcore_cognitive_registry.sql'
    && f !== '0101_collaboration_rooms.sql').sort()) {
    await pg.pool.query(await readFile(path.join('migrations', file), 'utf8'));
  }
  const assets = new Map(); const requests = []; let failAudio = false; let postsCreated = 1;
  let blockAudio; let silentAudio = false; let missingAudio = false; let invalidAudio = false;
  let failAudioUpload = false; const dispatchResponses = [];
  const wav = Buffer.alloc(160044);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(160000, 40);
  for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.round(6000 * Math.sin((i - 44) / 2 * Math.PI * 220 / 4000)), i);
  const png = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=purple:s=64x64', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-']);
  process.env.ADMIN_EMAIL = 'admin@fixture.invalid'; process.env.PUBLIC_BASE_URL = 'https://fixture.invalid'; process.env.BEAT_DURATION_SECONDS = '10';
  const fixture = globalThis.__beatLoopFixture = {
    db: drizzle(pg.pool), pool: pg.pool,
    generations: new Map(),
    storage: {
      async uploadFile(bytes, category, filename) {
        if (failAudioUpload && category === 'beats') throw new Error('fixture audio storage unavailable');
        const key = `${category}/${filename}`; assets.set(key, Buffer.from(bytes)); return key;
      },
      async uploadGeneratedFile(bytes, owner, category, filename) { const key = `users/${owner}/${category}/${filename}`; assets.set(key, Buffer.from(bytes)); return key; },
      async downloadFile(key) {
        if (assets.has(key)) return assets.get(key);
        assert(fixture.pythonObjects && key.startsWith('users/loop-admin/'), 'requested durable fixture asset must exist for its owner');
        return readFile(path.join(fixture.pythonObjects, key));
      },
      async deleteFile(key) { assets.delete(key); },
      async getDownloadUrl(key) { return `/api/storage/file/${encodeURIComponent(key)}`; },
    },
    async prepare(endpoint, body) {
      requests.push({ endpoint, body });
      if (fixture.actualOrigin) {
        const response = await previous.fetch(`${fixture.actualOrigin}/api/awareness/unified/context`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fixture.privateKey}`, 'X-MaxCore-User-Id': 'loop-admin' },
          body: JSON.stringify({ modality: endpoint.endsWith('/audio') ? 'audio' : 'image', platform: body.platform }),
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, 200); const receipt = await response.json();
        assert.equal(receipt.ready, true); fixture.actualSnapshot = receipt.snapshot_id;
        return { ...body, awareness: receipt };
      }
      return { ...body, awareness: { snapshot_id: 'public-fixture-scan', awareness: 'Current public music signals', expires_at: Date.now() / 1000 + 60 } };
    },
    async infer() { return { hook: 'Find your next sound.', body: 'Preview this original beat and explore the license.', cta: 'License this beat.' }; },
    async dispatch(campaignId) {
      const result = dispatchResponses.shift() ?? {
        success: postsCreated > 0,
        message: 'Fixture dispatch',
        results: { postsCreated, platformsUsed: postsCreated ? ['instagram'] : [], errors: [] },
      };
      if (result.success && (result.results?.postsCreated ?? 0) > 0) {
        await pg.pool.query("UPDATE ad_campaigns SET status='active' WHERE id=$1", [campaignId]);
      }
      return result;
    },
  };
  globalThis.fetch = async (url, init) => {
    const value = String(url);
    if (fixture.actualOrigin && new URL(value).origin === fixture.actualOrigin) {
      const response = await previous.fetch(url, init);
      if (value.endsWith('/api/generate/audio') || value.endsWith('/api/generate/image')) {
        const result = await response.clone().json(); fixture.actualResults.push(result);
      }
      return response;
    }
    if (value.endsWith('/api/health')) return Response.json({ ok: true });
    if (value.endsWith('/api/generate/audio')) {
      if (blockAudio) await blockAudio;
      const body = JSON.parse(init.body); assert.equal(body.owner_id, 'loop-admin'); assert.equal(body.instrument, 'ensemble');
      assert.equal(body.awareness.snapshot_id, 'public-fixture-scan');
      assert.equal(body.dedicated_controls.duration_sec, 10); assert.equal(body.dedicated_controls.instrument, 'ensemble');
      assert.equal(body.style, undefined); assert.equal(body.context.semantic_style_applied, false);
      if (missingAudio) return Response.json({ backend: 'fixture-audio' });
      if (invalidAudio) return Response.json({ wav_b64: Buffer.from('not-a-wav').toString('base64') });
      return failAudio ? Response.json({ error: 'Renderer unavailable' }, { status: 503 }) : Response.json({ wav_b64: (silentAudio ? Buffer.concat([wav.subarray(0,44), Buffer.alloc(wav.length - 44)]) : wav).toString('base64'), backend: 'fixture-audio', bpm: 128, key: 'D minor', genre: 'house', mood: 'bright' });
    }
    if (value.endsWith('/api/generate/image')) {
      const body = JSON.parse(init.body); assert.equal(body.owner_id, 'loop-admin'); assert.equal(body.awareness.snapshot_id, 'public-fixture-scan');
      assert.equal(init.headers['X-MaxCore-User-Id'], 'loop-admin');
      assert.equal(body.dedicated_controls.mode, 'poster'); assert.equal(body.style, undefined);
      return Response.json({ url: '/uploads/images/fixture.png' });
    }
    if (value.endsWith('/uploads/images/fixture.png')) return new Response(png, { headers: { 'content-type': 'image/png' } });
    throw new Error(`Unexpected fixture transport: ${value}`);
  };
  const serviceBoundaries = {
    '../db.js': 'export const {db,pool}=globalThis.__beatLoopFixture;',
    '../logger.js': 'export const logger={info(){},warn(){},error(){}};',
    './storageService.js': 'export const storageService=globalThis.__beatLoopFixture.storage;',
    './audioSourceAuthorization.js': 'export async function authorizeAudioSource(url,owner){const key=decodeURIComponent(url.slice("/api/storage/file/".length));if(!key.startsWith(`users/${owner}/`))throw new Error("Wrong generated asset owner");await globalThis.__beatLoopFixture.storage.downloadFile(key);}',
    '../infrastructure/distributedCache.js': 'export const distributedCache={invalidatePattern:async()=>{}};',
    './unifiedAIController.js': 'export const MaxCoreAIClient={infer:(...args)=>globalThis.__beatLoopFixture.infer(...args)};',
    './awarenessContext.js': 'export async function getAwarenessContext(){return {contextString:"Public fixture signals"};}',
    './generationAwareness.js': 'export const prepareGenerationAwareness=(...args)=>globalThis.__beatLoopFixture.prepare(...args);export const usesGenerationAwareness=()=>true;',
    './userPocketDimensionService.js': 'export const userPocketService={async recordGeneration(userId,record){if(!userId)throw new Error("Generation owner is required");const rows=globalThis.__beatLoopFixture.generations.get(userId)||new Map();rows.set(record.generationId,{...rows.get(record.generationId),...record,userId});globalThis.__beatLoopFixture.generations.set(userId,rows);return record.generationId;},async updateGeneration(userId,generationId,updates){const rows=globalThis.__beatLoopFixture.generations.get(userId);const row=rows?.get(generationId);if(!row)return false;rows.set(generationId,{...row,...updates,userId});return true;}};',
    './maxcoreClient.js': 'export const MaxCoreAIClient={async acquireGenerationAdmission(){return ()=>{};},retainGenerationJob(){return false;},releaseGenerationJob(){return false;}};',
    './adaptiveGenerationEngine.js': 'export async function recordGeneration(){}',
    './advertisingDispatchService.js': 'export const advertisingDispatchService={activateCampaign:(...args)=>globalThis.__beatLoopFixture.dispatch(...args)};export const isSocialTokenOrConnectionError=()=>false;export async function notifySocialConnectionIssue(){}',
    '../instrument.js': 'export function captureSentryException(){}',
    './maxcoreConnector.js': 'export const getMaxcoreOrigin=()=>globalThis.__beatLoopFixture.actualOrigin||"http://maxcore.fixture";export const getMaxcoreOriginOrDefault=getMaxcoreOrigin;export const getMaxcoreGenerationKey=()=>globalThis.__beatLoopFixture.privateKey||"fixture-private-channel";export const getMaxcoreGenerationHeaders=()=>({Authorization:`Bearer ${getMaxcoreGenerationKey()}`,"X-MaxCore-User-Id":"loop-admin"});export const getMaxcoreAdminHeaders=()=>({});export const isAllowedMaxcoreMediaPath=p=>/^\\/uploads\\//.test(p);',
  };
  const service = (await loadDatabaseSubject(
    'server/services/beatMoneyLoopService.ts',
    serviceBoundaries,
  )).beatMoneyLoopService;
  await pg.pool.query("INSERT INTO users(id,email,password,role) VALUES('loop-admin','admin@fixture.invalid','fixture','admin'),('buyer','buyer@fixture.invalid','fixture','user')");
  // Promotion's expensive video renderer is a port; actual preview extraction and
  // artifact decoding above still execute, and real campaign/creative rows persist.
  service._renderAdVideo = async () => ({ absPath: '/fixture/ad.mp4', storageUrl: 'https://fixture.invalid/ad.mp4' });
  let first;
  await t.test('concurrent initialization creates exactly one paused state row', async () => {
    const states = await Promise.all(Array.from({ length: 12 }, () => service._ensureStateRow()));
    assert(states.every(s => s.id === 'singleton' && s.enabled === false));
    assert.equal((await pg.pool.query('SELECT count(*)::int AS n FROM beat_money_loop_state')).rows[0].n, 1);
    assert.equal((await service.tick()).reason, 'disabled');
  });
  await t.test('generates decoded audio, a shorter private preview, awareness artwork, atomic listing and royalty ownership', async () => {
    first = await service.runCycle('manual', { genre: 'house', key: 'D minor' });
    assert.equal(first.status, 'awaiting_sale'); assert.equal(first.advertised, true);
    const listing = (await pg.pool.query("SELECT * FROM listings WHERE metadata->>'beatId'=$1", [first.beatId])).rows[0];
    assert.equal(listing.user_id, 'loop-admin'); assert.equal(listing.metadata.key, 'D minor'); assert.equal(listing.metadata.bpm, 128);
    const accountGenerations = [...(fixture.generations.get('loop-admin')?.values() ?? [])];
    assert(accountGenerations.some(row => row.type === 'audio' && row.status === 'completed'));
    assert(accountGenerations.some(row => row.type === 'image' && row.status === 'completed'));
    assert(accountGenerations.every(row => row.userId === 'loop-admin' && row.metadata?.request_id === row.generationId));
    assert.notEqual(listing.audio_url, listing.preview_url); assert(listing.artwork_url);
    assert(listing.artwork_url.startsWith('/api/storage/public/storefronts'));
    const full = assets.get(listing.audio_url.slice('/api/marketplace/audio/'.length));
    const preview = assets.get(listing.preview_url.slice('/api/marketplace/audio/'.length));
    assert(full.length > preview.length && preview.length > 1024);
    assert.equal((await pg.pool.query('SELECT percentage FROM royalty_splits WHERE release_id=$1', [first.beatId])).rows[0].percentage, 100);
    assert(requests.some(r => r.endpoint === '/api/generate/image'));
    const cycle = (await pg.pool.query('SELECT campaign_id FROM beat_money_loop_cycles WHERE id=$1', [first.cycleId])).rows[0];
    assert(cycle.campaign_id, 'cycle must retain its promotion campaign');
    const campaign = (await pg.pool.query('SELECT budget,objective,metadata,creative_ids,status FROM ad_campaigns WHERE id=$1', [cycle.campaign_id])).rows[0];
    assert.equal(campaign.budget, 0, 'organic promotion must not create paid-ad spend');
    assert.equal(campaign.objective, 'beat_sales');
    assert.equal(campaign.metadata.source, 'beat-money-loop');
    assert.equal(campaign.metadata.organicOnly, true);
    const creative = (await pg.pool.query('SELECT * FROM ad_creatives WHERE campaign_id=$1', [cycle.campaign_id])).rows[0];
    assert(creative, 'a persisted creative must be attached to the campaign');
    assert(campaign.creative_ids.includes(creative.id));
    assert(creative.description.includes('Preview this original beat'));
    assert(creative.media_url.startsWith('https://fixture.invalid/'));
    assert(creative.landing_url.includes('/marketplace/beat/'));
    assert.equal((await service.getStatus()).nextRunAt, null, 'manual run must not reschedule a paused loop');
  });
  await t.test('initial inventory progress survives a service restart and counts only playable listings', async () => {
    await pg.pool.query(`
      UPDATE beat_money_loop_state
      SET enabled=true, initial_inventory_started_at=now(), next_run_at=now()
      WHERE id='singleton'
    `);
    assert.equal(await service._countPlayableInventory(), 1);

    // Load a fresh service instance over the same disposable database, as a
    // restarted application process would. Progress comes from durable rows,
    // not an in-memory counter or the lost scheduler queue.
    const restarted = (await loadDatabaseSubject(
      'server/services/beatMoneyLoopService.ts',
      serviceBoundaries,
    )).beatMoneyLoopService;
    const progress = await restarted.getStatus();
    assert.deepEqual(progress.initialInventory, {
      target: 20,
      playableListings: 1,
      remaining: 19,
      status: 'in_progress',
    });

    const listing = (await pg.pool.query(
      "SELECT id FROM listings WHERE metadata->>'beatId'=$1",
      [first.beatId],
    )).rows[0];
    await pg.pool.query('UPDATE listings SET is_published=false WHERE id=$1', [listing.id]);
    assert.equal(await restarted._countPlayableInventory(), 0, 'unpublished listings do not count toward the target');
    await pg.pool.query('UPDATE listings SET is_published=true WHERE id=$1', [listing.id]);
    assert.equal(await restarted._countPlayableInventory(), 1);
  });
  await t.test('missing or invalid MaxCore audio is reported as beat-generation failure', async () => {
    const before = Number((await pg.pool.query('SELECT count(*) AS n FROM listings')).rows[0].n);
    missingAudio = true;
    const missing = await service.runCycle('manual');
    missingAudio = false;
    assert.equal(missing.status, 'failed');
    assert.equal(missing.stage, 'beat_generation');
    assert.match(missing.error, /Beat generation failed:.*MaxCore returned no wav_b64/);

    invalidAudio = true;
    const invalid = await service.runCycle('manual');
    invalidAudio = false;
    assert.equal(invalid.status, 'failed');
    assert.equal(invalid.stage, 'beat_generation');
    assert.match(invalid.error, /MaxCore audio payload size is invalid/);
    assert.equal(Number((await pg.pool.query('SELECT count(*) AS n FROM listings')).rows[0].n), before);
  });
  await t.test('audio storage failure is reported as upload/listing failure without a listing', async () => {
    const before = await pg.pool.query('SELECT (SELECT count(*) FROM beats)::int AS beats,(SELECT count(*) FROM listings)::int AS listings');
    failAudioUpload = true;
    const result = await service.runCycle('manual');
    failAudioUpload = false;
    assert.equal(result.status, 'failed');
    assert.equal(result.stage, 'upload_listing');
    assert.match(result.error, /Upload\/listing failed: fixture audio storage unavailable/);
    const after = await pg.pool.query('SELECT (SELECT count(*) FROM beats)::int AS beats,(SELECT count(*) FROM listings)::int AS listings');
    assert.deepEqual(after.rows[0], before.rows[0]);
  });
  await t.test('failed ad rendering keeps the listing but creates no incomplete campaign', async () => {
    const before = Number((await pg.pool.query('SELECT count(*) AS n FROM ad_campaigns')).rows[0].n);
    const render = service._renderAdVideo;
    service._renderAdVideo = async () => { throw new Error('fixture renderer unavailable'); };
    let result;
    try { result = await service.runCycle('manual'); }
    finally { service._renderAdVideo = render; }
    assert.equal(result.status, 'awaiting_sale');
    assert.equal(result.stage, 'promotion_creative');
    assert.match(result.error, /Promotion creative generation failed: Ad video render failed/);
    const cycle = (await pg.pool.query('SELECT status,campaign_id,error_message FROM beat_money_loop_cycles WHERE id=$1', [result.cycleId])).rows[0];
    assert.equal(cycle.status, 'awaiting_sale');
    assert.equal(cycle.campaign_id, null);
    assert.match(cycle.error_message, /^Promotion creative generation failed:/);
    assert.equal(Number((await pg.pool.query('SELECT count(*) AS n FROM ad_campaigns')).rows[0].n), before);
  });
  await t.test('a second replica cannot run or orphan an active cycle while its database lock is held', async () => {
    const lock = await pg.pool.connect();
    try {
      await lock.query("SELECT pg_advisory_lock(hashtextextended('beat-money-loop:cycle',0))");
      await pg.pool.query("INSERT INTO beat_money_loop_cycles(id,status,started_at,triggered_by) VALUES('active-old','generating',now()-interval '2 days','schedule')");
      await assert.rejects(service.runCycle('manual'), /another worker/);
      await service.recoverOrphanedCycles();
      assert.equal((await pg.pool.query("SELECT status FROM beat_money_loop_cycles WHERE id='active-old'")).rows[0].status, 'generating');
    } finally { await lock.query("SELECT pg_advisory_unlock(hashtextextended('beat-money-loop:cycle',0))"); lock.release(); }
    await service.recoverOrphanedCycles();
    assert.equal((await pg.pool.query("SELECT status FROM beat_money_loop_cycles WHERE id='active-old'")).rows[0].status, 'failed');
    assert.equal(service.isCycleInFlight(), false);
  });
  await t.test('only a completed marketplace settlement marks sold; replay does not duplicate seller earnings', async () => {
    const listing = (await pg.pool.query("SELECT id FROM listings WHERE metadata->>'beatId'=$1", [first.beatId])).rows[0];
    await pg.pool.query("INSERT INTO orders(id,user_id,seller_id,listing_id,license_type,amount,currency,status) VALUES('sale','buyer','loop-admin',$1,'basic',29.99,'usd','pending')", [listing.id]);
    assert.equal(await service.recordMarketplaceSale('sale'), false);
    await pg.pool.query("UPDATE orders SET status='completed' WHERE id='sale'");
    assert.equal(await service.recordMarketplaceSale('sale'), false);
    await pg.pool.query("INSERT INTO commerce_sources(id,kind,currency,gross_cents,fee_cents) VALUES('sale','marketplace','usd',2999,300)");
    await pg.pool.query("INSERT INTO commerce_allocations(id,source_id,user_id,currency,amount_cents,reversed_cents) VALUES('seller-allocation','sale','loop-admin','usd',2699,0)");
    assert.equal(await service.recordMarketplaceSale('sale'), true);
    await service.recordMarketplaceSale('sale'); await service.analyseRecentCycles(); await service.analyseRecentCycles();
    let row = (await pg.pool.query('SELECT status,revenue_cents FROM beat_money_loop_cycles WHERE id=$1', [first.cycleId])).rows[0];
    assert.equal(row.status, 'sold'); assert.equal(row.revenue_cents, 2699);
    await pg.pool.query("UPDATE commerce_allocations SET reversed_cents=500 WHERE id='seller-allocation'");
    await service.analyseRecentCycles();
    row = (await pg.pool.query('SELECT revenue_cents FROM beat_money_loop_cycles WHERE id=$1', [first.cycleId])).rows[0];
    assert.equal(row.revenue_cents, 2199); assert.equal((await service.getStatus()).totalRevenueCents, 2199);
  });
  await t.test('zero published posts is reported honestly while retaining the payable listing', async () => {
    postsCreated = 0;
    const result = await service.runCycle('manual');
    assert.equal(result.status, 'awaiting_sale'); assert.equal(result.advertised, false); assert.match(result.note, /No social posts/);
    assert.equal(result.stage, 'social_dispatch');
    assert.match((await pg.pool.query('SELECT error_message FROM beat_money_loop_cycles WHERE id=$1', [result.cycleId])).rows[0].error_message, /Social promotion not posted/);
  });
  await t.test('promotion retries do not mark posts applied without provider success', async () => {
    const [cycle] = (await pg.pool.query("SELECT id,campaign_id FROM beat_money_loop_cycles WHERE status='awaiting_sale' AND campaign_id IS NOT NULL ORDER BY started_at DESC LIMIT 1")).rows;
    dispatchResponses.push({
      success: false,
      message: 'provider reported an error after creating a result',
      error: 'dispatch not confirmed',
      results: { postsCreated: 1, platformsUsed: ['instagram'], errors: [] },
    });
    const failed = await service.retryUnpostedPromotions(1);
    assert.deepEqual(failed, { retried: 1, posted: 0 });
    let state = (await pg.pool.query('SELECT error_message FROM beat_money_loop_cycles WHERE id=$1', [cycle.id])).rows[0];
    assert.match(state.error_message, /Social promotion not posted/);
    const metadata = (await pg.pool.query('SELECT metadata FROM ad_campaigns WHERE id=$1', [cycle.campaign_id])).rows[0].metadata;
    assert.notEqual(metadata.lastPromotionResult, 'posted');

    dispatchResponses.push({
      success: true,
      message: 'Fixture retry posted',
      results: { postsCreated: 1, platformsUsed: ['instagram'], errors: [] },
    });
    const recovered = await service.retryUnpostedPromotions(1);
    assert.deepEqual(recovered, { retried: 1, posted: 1 });
    state = (await pg.pool.query('SELECT error_message FROM beat_money_loop_cycles WHERE id=$1', [cycle.id])).rows[0];
    assert.equal(state.error_message, null);
  });
  await t.test('concurrent manual requests cannot overlap and pause clears queued cycles', async () => {
    let release;
    blockAudio = new Promise(resolve => { release = resolve; });
    const active = service.runCycle('manual');
    assert.equal(service.isCycleInFlight(), true);
    await assert.rejects(service.runCycle('manual'), /already in-flight/);
    service._pendingQueue.push({ genre: 'house' });
    await service.disable(); assert.equal(service._pendingQueue.length, 0);
    release(); blockAudio = undefined;
    assert.equal((await active).status, 'awaiting_sale');
    assert.equal((await service.getStatus()).nextRunAt, null);
  });
  await t.test('listing failure rolls back beat and royalty rows and removes public/audio uploads', async () => {
    const counts = async () => (await pg.pool.query('SELECT (SELECT count(*) FROM beats)::int AS beats, (SELECT count(*) FROM listings)::int AS listings, (SELECT count(*) FROM royalty_splits)::int AS splits')).rows[0];
    const before = await counts();
    const publicKeys = () => [...assets.keys()].filter(k => !k.startsWith('users/')).sort();
    const keys = publicKeys();
    await pg.pool.query("CREATE FUNCTION fixture_reject_listing() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture listing rejected'; END $$; CREATE TRIGGER fixture_reject_listing BEFORE INSERT ON listings FOR EACH ROW EXECUTE FUNCTION fixture_reject_listing()");
    try {
      assert.equal((await service.runCycle('manual')).status, 'failed');
      assert.deepEqual(await counts(), before); assert.deepEqual(publicKeys(), keys);
    } finally { await pg.pool.query('DROP TRIGGER fixture_reject_listing ON listings; DROP FUNCTION fixture_reject_listing()'); }
  });
  await t.test('silent audio is rejected before listing even without renderer quality metadata', async () => {
    silentAudio = true;
    const before = (await pg.pool.query('SELECT count(*) AS n FROM listings')).rows[0].n;
    const result = await service.runCycle('manual');
    assert.equal(result.status, 'failed'); assert.match(result.error, /silent or too quiet/);
    assert.equal((await pg.pool.query('SELECT count(*) AS n FROM listings')).rows[0].n, before);
    silentAudio = false;
  });
  await t.test('renderer failure lists nothing, releases the slot and records backoff', async () => {
    failAudio = true;
    const failuresBefore = (await service.getStatus()).failedCycles;
    const before = Number((await pg.pool.query('SELECT count(*) AS n FROM listings')).rows[0].n);
    const result = await service.runCycle('manual'); assert.equal(result.status, 'failed'); assert.equal(service.isCycleInFlight(), false);
    assert.equal(Number((await pg.pool.query('SELECT count(*) AS n FROM listings')).rows[0].n), before);
    const status = await service.getStatus();
    assert.equal(status.failedCycles, failuresBefore + 1); assert.equal(status.currentCadenceMs, 12 * 60 * 60 * 1000);
    await service.disable(); assert.equal((await service.tick()).reason, 'disabled');
  });
  await t.test('real Python ASGI synthesizes and delivers beat audio and poster into the SQL listing without a checkpoint', { timeout: 120000 }, async () => {
    const listener = createServer();
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const pythonRoot = path.join(root, 'python-media');
    const packagedPython = path.resolve('python_runtime/bin/python3');
    const pythonRuntime = resolvePythonRuntime(process.cwd(),
      process.env.MAXBOOSTER_TEST_PYTHON || (existsSync(packagedPython) ? packagedPython : undefined),
      process.env);
    const mediaBinPaths = [];
    const req = createRequire(import.meta.url);
    try {
      const ffmpegResolved = req('ffmpeg-static');
      const ffmpegPath = typeof ffmpegResolved === 'string' ? ffmpegResolved : ffmpegResolved?.default;
      if (ffmpegPath && existsSync(ffmpegPath)) mediaBinPaths.push(path.dirname(ffmpegPath));
    } catch {}
    try {
      const ffprobeResolved = req('ffprobe-static');
      const ffprobePath = typeof ffprobeResolved === 'string' ? ffprobeResolved : ffprobeResolved?.path;
      if (ffprobePath && existsSync(ffprobePath)) mediaBinPaths.push(path.dirname(ffprobePath));
    } catch {}
    const childPath = mediaBinPaths.length > 0
      ? `${mediaBinPaths.join(path.delimiter)}${path.delimiter}${process.env.PATH ?? ''}`
      : process.env.PATH;
    const child = spawn(pythonRuntime.executable, [
      'tests/payment-processing/helpers-beat-media-asgi.py', pythonRoot, String(port),
    ], { env: createPythonChildEnvironment(pythonRuntime, {
      PATH: childPath, HOME: root, LANG: 'C', TZ: 'UTC',
    }),
    stdio: ['ignore', 'pipe', 'pipe'] });
    let diagnostics = ''; child.stdout.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-3000); });
    child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-3000); });
    try {
      const origin = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 45000; let ready = false; let spawnFailure = '';
      child.once('error', error => { spawnFailure = error.message; });
      while (Date.now() < deadline) {
        if (spawnFailure) throw new Error(`Actual ASGI fixture could not spawn: ${spawnFailure}`);
        if (child.exitCode !== null) throw new Error(`Actual ASGI fixture exited: ${diagnostics}`);
        try { const response = await previous.fetch(`${origin}/_fixture/health`, { signal: AbortSignal.timeout(2000) }); if (response.ok) { assert.equal((await response.json()).model_loaded, false); ready = true; break; } } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert(ready, `Actual ASGI fixture did not start within 45s (pid=${child.pid ?? 'unavailable'}): ${spawnFailure || diagnostics || 'no startup output'}`);
      fixture.actualOrigin = origin; fixture.privateKey = 'isolated-dedicated-media-channel';
      fixture.pythonObjects = path.join(pythonRoot, 'durable'); fixture.actualResults = [];
      failAudio = false; silentAudio = false; postsCreated = 0;
      const cycle = await service.runCycle('manual');
      assert.equal(cycle.status, 'awaiting_sale', JSON.stringify({ cycle, diagnostics, responses: fixture.actualResults }).slice(-10000));
      assert.equal(cycle.advertised, false);
      assert.equal(fixture.actualResults.length, 2, 'actual audio and artwork ASGI requests must both execute');
      for (const result of fixture.actualResults) {
        assert.equal(result.status, 'completed'); assert.equal(result.delivery_status, 'durable');
        assert.equal(result.checkpoint_inference, false); assert.equal(result.generation_plan.checkpoint, '');
        assert.equal(result.snapshot_id, fixture.actualSnapshot); assert.equal(result.receipt.owner_id, 'loop-admin');
        assert.equal(result.validation.artifact_validated, true); assert.equal(result.capability.trained, false);
        assert.equal(result.validation.quality, 'not_evaluated');
        const key = decodeURIComponent(result.url.slice('/api/storage/file/'.length));
        const bytes = await fixture.storage.downloadFile(key);
        assert.equal(bytes.length, result.receipt.size_bytes);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), result.receipt.sha256);
      }
      const audio = fixture.actualResults.find(result => result.capability.kind === 'synthesis');
      assert.equal(audio.receipt.effective_controls.instrument, 'ensemble');
      assert.equal(audio.receipt.effective_controls.key, 'C minor');
      assert.equal(audio.receipt.effective_controls.bpm, 120);
      assert.equal(audio.receipt.effective_controls.sample_rate, 44100);
      assert.equal(audio.receipt.effective_controls.arrangement, 'structured');
      assert.equal(audio.receipt.duration, 10);
      const poster = fixture.actualResults.find(result => result.capability.kind === 'layout');
      assert.equal(poster.receipt.width, 640); assert.equal(poster.receipt.height, 640);
      const persisted = (await pg.pool.query('SELECT audio_gen_backend,scan_context FROM beat_money_loop_cycles WHERE id=$1', [cycle.cycleId])).rows[0];
      assert.equal(persisted.audio_gen_backend, 'digital-gpu-parametric-synth');
      assert.equal(persisted.scan_context.tempo, audio.receipt.effective_controls.bpm);
      assert.equal(persisted.scan_context.genre, undefined);
      assert.equal(persisted.scan_context.mood, undefined);
      const listing = (await pg.pool.query("SELECT * FROM listings WHERE metadata->>'beatId'=$1", [cycle.beatId])).rows[0];
      assert(listing.artwork_url); assert.notEqual(listing.audio_url, listing.preview_url);
      assert.equal(listing.category, 'instrumental');
      assert.equal(listing.metadata.genre, 'instrumental');
      assert.equal(listing.metadata.mood, 'unspecified');
      assert.equal(listing.metadata.genreSource, 'unspecified');
      assert.equal(listing.metadata.moodSource, 'unspecified');
      assert.equal(listing.metadata.key, audio.receipt.effective_controls.key);
      assert.equal(listing.metadata.bpm, audio.receipt.effective_controls.bpm);
      assert(!/trap|dark|professionally|cinematic|exclusive rights available/i.test(listing.description));
      const deliveredAudio = await fixture.storage.downloadFile(decodeURIComponent(audio.url.slice('/api/storage/file/'.length)));
      assert.deepEqual(assets.get(listing.audio_url.slice('/api/marketplace/audio/'.length)), deliveredAudio);
      assert.equal((await pg.pool.query('SELECT percentage FROM royalty_splits WHERE release_id=$1', [cycle.beatId])).rows[0].percentage, 100);
    } finally {
      delete fixture.actualOrigin; delete fixture.privateKey; delete fixture.pythonObjects;
      child.kill('SIGTERM');
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 3000))]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
});
