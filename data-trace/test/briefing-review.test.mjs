import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { createDataTraceServer } from '../src/server.mjs';

test('read-only briefing separates review events from observations and preserves source context in a rebuild', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dt-briefing-review-'));
  const databasePath = join(dir, 'review.sqlite');
  const { server, db } = createDataTraceServer({ databasePath, env: {} });
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    else db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const baseRow = db.prepare("SELECT * FROM updates LIMIT 1").get();
  const columns = Object.keys(baseRow);
  const insert = db.prepare(`INSERT INTO updates (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
  function addUpdate(id, patch) {
    const row = { ...baseRow, id, external_id: id, title: id, regulation_id: null, jurisdiction: 'HK',
      status: 'published', event_date: '2099-01-01', event_type: 'amendment', ...patch };
    insert.run(...columns.map((column) => row[column]));
  }
  addUpdate('b-tie', {});
  addUpdate('a-tie', { summary_zh: '', source_url: 'https://example.invalid/official-a' });
  for (let i = 0; i < 3; i++) addUpdate('older-reviewed-' + i, { event_date: '2000-01-02' });
  addUpdate('newer-pending', { event_date: '2099-01-02', status: 'pending_review' });
  addUpdate('newer-retracted', { event_date: '2099-01-02', status: 'retracted' });
  addUpdate('new-capture', { event_date: '2000-01-01', event_type: 'source_refresh', source_checked_at: '2099-01-04T03:00:00Z' });
  addUpdate('old-capture', { event_date: '2099-01-02', event_type: 'source_refresh', source_checked_at: '2099-01-02T01:00:00Z' });
  // A scope can have source observations but no saved candidate regulatory event.
  db.prepare("UPDATE updates SET status='retracted' WHERE jurisdiction='SG'").run();
  addUpdate('sg-observation', { jurisdiction: 'SG', event_type: 'source_refresh', source_checked_at: '2099-01-01T00:00:00Z' });
  const run = db.prepare('INSERT INTO ingestion_runs (id,source_name,started_at,completed_at,status,inserted_count) VALUES (?,?,?,?,?,?)');
  run.run('hk-failed', 'PCPD Hong Kong', '2099-01-02T01:00:00Z', '2099-01-02T01:00:01Z', 'failed', 0);
  run.run('sg-empty', 'Monetary Authority of Singapore', '2099-01-02T02:00:00Z', '2099-01-02T02:00:01Z', 'succeeded', 0);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const get = (scope) => fetch(url + '/api/briefings/review?' + new URLSearchParams({ jurisdiction: scope }));
  const hk = (await (await get('HK')).json()).data;
  assert.deepEqual(hk.updates.slice(0, 2).map((row) => row.id), ['a-tie', 'b-tie']);
  assert.equal(hk.updates[0].summaryZh, '');
  assert.equal(hk.updates[0].sourceUrl, 'https://example.invalid/official-a');
  assert.ok(hk.updates.every((row) => row.jurisdiction === 'HK' && row.eventType !== 'source_refresh' && !row.id.startsWith('newer-')));
  assert.deepEqual(hk.observations.map((row) => row.id), ['new-capture', 'old-capture']);
  assert.equal(hk.observations[0].capturedAt, '2099-01-04T03:00:00Z');
  assert.equal(hk.refreshRecords, 2);
  assert.equal(hk.sources.find((row) => row.code === 'pcpd-press').status, 'failed');
  const sg = (await (await get('SG')).json()).data;
  assert.deepEqual(sg.updates, []);
  assert.equal(sg.observations[0].id, 'sg-observation');
  assert.deepEqual(new Set(sg.sources.map((row) => row.status)), new Set(['empty', 'unknown']));
  assert.equal((await get('MO')).status, 422);
  assert.equal((await get('__proto__')).status, 422);
  const old = (await (await fetch(url + '/api/briefings/preview?jurisdiction=HK')).json()).data;
  assert.ok(old.updates.some((row) => row.eventType === 'source_refresh'), 'existing preview remains compatible');

  const out = join(dir, 'site');
  mkdirSync(out);
  const prior = { sources: [{ code: 'pcpd-press', jurisdiction: 'HK', name: 'PCPD Hong Kong',
    checkedAt: '2099-01-01T10:00:00Z', lastSuccessfulAt: '2099-01-01T10:00:00Z', status: 'available' }] };
  writeFileSync(join(out, 'source-status.json'), JSON.stringify(prior));
  const build = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/build-static-demo.mjs', import.meta.url))], {
    env: { ...process.env, DEMO_DATABASE_PATH: databasePath, DEMO_OUTPUT_DIR: out,
      DEMO_SNAPSHOT_PATH: join(dir, 'no-previous-snapshot.json') },
    encoding: 'utf8', timeout: 30000
  });
  assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
  const context = { window: { fetch: async () => { throw new Error('unexpected external request'); } },
    location: { origin: 'https://example.invalid' }, URL, URLSearchParams, Promise };
  vm.createContext(context);
  vm.runInContext(readFileSync(join(out, 'static-data.js'), 'utf8'), context);
  const demo = await context.window.fetch('/api/briefings/review?jurisdiction=HK');
  const baked = JSON.parse(JSON.stringify(await demo.json())).data;
  assert.deepEqual(baked.updates, hk.updates);
  assert.deepEqual(baked.observations, hk.observations);
  assert.deepEqual(baked.sources.find((row) => row.code === 'pcpd-press'), {
    ...hk.sources.find((row) => row.code === 'pcpd-press'), lastSuccessfulAt: prior.sources[0].lastSuccessfulAt
  });
  assert.equal((await context.window.fetch('/api/briefings/review?jurisdiction=MO')).status, 422);
  assert.equal((await context.window.fetch('/api/briefings/review?jurisdiction=__proto__')).status, 422);
  assert.equal((await context.window.fetch('/api/briefings/review', { method: 'POST' })).status, 403);
});
