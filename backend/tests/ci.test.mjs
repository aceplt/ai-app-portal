import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('./') && context.parentURL?.endsWith('.ts') && !specifier.endsWith('.ts')) specifier += '.ts';
  return next(specifier, context);
}});
globalThis.fetch = async () => { throw new Error('Tests forbid real network access'); };
const { default: worker } = await import('../src/index.ts');
const dbFunctions = await import('../src/db.ts');
const { verifyRepository, parseRepository } = await import('../src/ci.ts');

test('approval routes require a configured admin key', async () => {
  const db = database(); seed(db);
  const response = await worker.fetch(request('/api/admin/approve', { id: 'one' }), { DB: db });
  assert.equal(response.status, 401);
});
for (const mode of ['manual-auto', 'scheduled', 'db-alias']) {
  test(`${mode} never approves missing CI even with enough likes`, async () => {
    const db = database(); seed(db);
    db.sqlite.exec("INSERT INTO votes(submissionId,userKey) VALUES('one','voter')");
    await withGithub({}, async () => {
      const env = { DB: db, ADMIN_KEY: 'test-admin', MIN_LIKES: '1' };
      if (mode === 'manual-auto') await worker.fetch(request('/api/admin/run-auto-approve', { minLikes: 1 }), env);
      else if (mode === 'scheduled') await worker.scheduled({}, env, {});
      else await dbFunctions.autoApproveByVotes(db, 1);
      assert.equal(db.sqlite.prepare('SELECT status FROM submissions').get().status, 'pending');
    });
  });
}
test('generic status setter cannot bypass CI with approved', async () => {
  const db = database(); seed(db);
  await assert.rejects(() => dbFunctions.setSubmissionStatus(db, 'one', 'approved'));
  assert.equal(db.sqlite.prepare('SELECT status FROM submissions').get().status, 'pending');
});
test('resubmitting an existing approved ID cannot replace its repository', async () => {
  const db = database(); seed(db, 'one', 'approved');
  const response = await worker.fetch(request('/api/submissions', { id: 'one', name: 'Replacement', githubUrl: 'https://github.com/evil/replacement' }), { DB: db });
  assert.equal(response.status, 409);
  assert.equal(db.sqlite.prepare('SELECT githubUrl FROM submissions').get().githubUrl, 'https://github.com/acme/tool');
});
test('submission validates the original repository input before saving', async () => {
  const db = database();
  const response = await worker.fetch(request('/api/submissions', { name: 'Tool', githubUrl: 'https://github.com/acme/tool/../other' }), { DB: db });
  assert.equal(response.status, 400);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM submissions').get().n, 0);
});
test('green submissions remain pending and return server verification', async () => {
  const db = database();
  await withGithub({ respond: passing }, async () => {
    const response = await worker.fetch(request('/api/submissions', { id: 'one', name: 'Tool', githubUrl: 'acme/tool.git', status: 'approved', verification_status: 'passed' }), { DB: db });
    const data = await response.json();
    assert.equal(response.status, 200); assert.equal(data.status, 'pending');
    assert.equal(data.verification.status, 'passed');
    const row = db.sqlite.prepare('SELECT * FROM submissions').get();
    assert.equal(row.status, 'pending'); assert.equal(row.githubUrl, 'https://github.com/acme/tool');
  });
});
test('admin recheck saves metadata and public listing does not leak pending apps', async () => {
  const db = database(); seed(db);
  const env = { DB: db, ADMIN_KEY: 'test-admin' };
  await withGithub({ respond: passing }, async () => {
    const response = await worker.fetch(request('/api/admin/verify', { id: 'one' }), env);
    assert.equal(response.status, 200);
    const pending = await worker.fetch(new Request('https://portal.test/api/admin/pending', { headers: { 'x-admin-key': 'test-admin' } }), env);
    const item = (await pending.json()).items[0];
    assert.equal(item.verification_status, 'passed'); assert.equal(item.status, 'pending');
    assert.equal(item.verification_sha, sha);
    const publicResponse = await worker.fetch(new Request('https://portal.test/api/apps?status=pending'), env);
    assert.equal(publicResponse.status, 401);
  });
});
for (const input of ['http://github.com/acme/tool', 'https://github.com.evil/acme/tool', 'https://evil@github.com/acme/tool', 'https://github.com:443/acme/tool', 'https://github.com/acme/tool/tree/main', 'https://github.com/acme/tool?x=1', 'https://github.com/acme/tool#x', 'https://github.com/acme/../tool', 'https://github.com/acme/%74ool', 'https://github.com/acme\\\\tool', ' https://github.com/acme/tool', 'acme/tool\n', 'a--b/tool', 'acme/..', 'acme/.git', 'github.com/acme/tool']) {
  test(`reject original malformed repo ${JSON.stringify(input)}`, () => assert.equal(parseRepository(input), null));
}
for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required', 'neutral', 'skipped', 'stale', null]) {
  test(`manual and auto approvals reject check conclusion ${conclusion}`, async () => {
    const db = database(); seed(db);
    db.sqlite.exec("INSERT INTO votes(submissionId,userKey) VALUES('one','voter')");
    await withGithub({ respond(url, data) { const value = passing(url, data); if (value.check_runs?.length) value.check_runs[0].conclusion = conclusion; return value; } }, async () => {
      const env = { DB: db, ADMIN_KEY: 'test-admin' };
      assert.equal((await worker.fetch(request('/api/admin/approve', { id: 'one' }), env)).status, 409);
      await worker.fetch(request('/api/admin/run-auto-approve', { minLikes: 1 }), env);
      assert.equal(db.sqlite.prepare('SELECT status FROM submissions').get().status, 'pending');
    });
  });
}
for (const httpError of [403, 404, 429, 500]) {
  test(`GitHub HTTP ${httpError} never approves manual or scheduled candidates`, async () => {
    const db = database(); seed(db); db.sqlite.exec("INSERT INTO votes(submissionId,userKey) VALUES('one','voter')");
    await withGithub({ httpError }, async () => {
      const env = { DB: db, ADMIN_KEY: 'test-admin', MIN_LIKES: '1' };
      assert.equal((await worker.fetch(request('/api/admin/approve', { id: 'one' }), env)).status, 409);
      await worker.scheduled({}, env, {});
      const row = db.sqlite.prepare('SELECT * FROM submissions').get();
      assert.equal(row.status, 'pending'); assert.equal(row.verification_status, 'unavailable');
    });
  });
}
test('latest run per app/name supersedes an older failure, not a pending rerun', async () => {
  for (const newestStatus of ['completed', 'in_progress', 'queued', 'waiting', 'requested']) {
    await withGithub({ respond(url, data) {
      if (!url.pathname.endsWith('/check-runs')) return data;
      const run = passing(url, data).check_runs[0];
      return { total_count: 2, check_runs: [{ ...run, id: 3, status: newestStatus }, { ...run, id: 2, conclusion: 'failure' }] };
    } }, async () => assert.equal((await verifyRepository('acme/tool')).status, newestStatus === 'completed' ? 'passed' : 'blocked'));
  }
});
test('latest statuses are evaluated per context, independently of successful checks', async () => {
  for (const state of ['success', 'pending', 'failure', 'error', 'unknown']) {
    await withGithub({ respond(url, data) {
      if (url.pathname.endsWith('/statuses')) return [{ id: 3, context: 'deploy', state }, { id: 2, context: 'deploy', state: 'failure' }];
      return passing(url, data);
    } }, async () => assert.equal((await verifyRepository('acme/tool')).status, state === 'success' ? 'passed' : 'blocked'));
  }
});
test('a successful legacy status alone qualifies', async () => {
  await withGithub({ respond: (url, data) => url.pathname.endsWith('/statuses') ? [{ id: 1, context: 'ci', state: 'success' }] : data }, async () => {
    const result = await verifyRepository('acme/tool'); assert.equal(result.status, 'passed'); assert.equal(result.checks, 0); assert.equal(result.statuses, 1);
  });
});
for (const [endpoint, field] of [['check-suites', 'check_suites'], ['actions/runs', 'workflow_runs']]) {
  test(`queued ${endpoint} blocks even before jobs are created`, async () => {
    await withGithub({ respond(url, data) {
      if (url.pathname.endsWith('/' + endpoint)) return { total_count: 1, [field]: [{ id: 1, head_sha: sha, status: 'queued', conclusion: null }] };
      return passing(url, data);
    } }, async () => assert.equal((await verifyRepository('acme/tool')).status, 'blocked'));
  });
}
test('a changed default branch HEAD blocks approval', async () => {
  let reads = 0;
  await withGithub({ respond(url, data) {
    if (url.pathname.endsWith('/branches/main')) return { commit: { sha: ++reads === 1 ? sha : 'b'.repeat(40) } };
    return passing(url, data);
  } }, async () => assert.equal((await verifyRepository('acme/tool')).reason, 'head_changed_retry'));
});
test('repository or moderation changes during verification cannot be overwritten', async () => {
  for (const mutation of ["githubUrl = 'https://github.com/other/tool'", "status = 'rejected'"]) {
    const db = database(); seed(db);
    await withGithub({ respond(url, data) { if (url.pathname.endsWith('/check-runs')) db.sqlite.exec(`UPDATE submissions SET ${mutation}`); return passing(url, data); } }, async () => {
      const response = await worker.fetch(request('/api/admin/approve', { id: 'one' }), { DB: db, ADMIN_KEY: 'test-admin' });
      assert.equal(response.status, 409); assert.notEqual(db.sqlite.prepare('SELECT status FROM submissions').get().status, 'approved');
    });
  }
});
test('check pagination includes failures on page two and fails closed at cap', async () => {
  for (const count of [101, 201]) {
    await withGithub({ respond(url, data) {
      if (!url.pathname.endsWith('/check-runs')) return data;
      const run = passing(url, data).check_runs[0];
      const page = Number(url.searchParams.get('page'));
      return { total_count: count, check_runs: page === 1 ? Array.from({ length: 100 }, (_, i) => ({ ...run, id: i + 1, name: 'job' + i })) : [{ ...run, id: 101, name: 'last', conclusion: 'failure' }] };
    } }, async ({ calls }) => {
      const result = await verifyRepository('acme/tool'); assert.notEqual(result.status, 'passed');
      if (count === 101) assert.ok(calls.some(x => x.url.searchParams.get('page') === '2'));
      else assert.equal(result.reason, 'incomplete_github_results');
    });
  }
});
test('status pagination sees newest contexts beyond the first page', async () => {
  await withGithub({ respond(url, data) {
    if (!url.pathname.endsWith('/statuses')) return data;
    return url.searchParams.get('page') === '1' ? Array.from({ length: 100 }, (_, i) => ({ id: 200 - i, context: 'ci' + i, state: 'success' })) : [{ id: 1, context: 'older-context', state: 'failure' }];
  } }, async () => assert.equal((await verifyRepository('acme/tool')).status, 'blocked'));
});
test('duplicate run IDs cannot masquerade as complete pagination', async () => {
  await withGithub({ respond(url, data) {
    if (!url.pathname.endsWith('/check-runs')) return data;
    const run = passing(url, data).check_runs[0];
    return { total_count: 2, check_runs: [run, run] };
  } }, async () => assert.equal((await verifyRepository('acme/tool')).status, 'unavailable'));
});
test('auto approval caps the batch and rotates failed entries', async () => {
  const db = database();
  for (const id of ['one', 'two', 'three']) { seed(db, id); db.sqlite.prepare('INSERT INTO votes(submissionId,userKey) VALUES(?,?)').run(id, 'voter'); }
  await withGithub({}, async () => assert.equal(await dbFunctions.autoApproveByLikes(db, 1), 0));
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM submissions WHERE verification_checked_at IS NOT NULL').get().n, 2);
  await withGithub({ respond: passing }, async () => assert.equal(await dbFunctions.autoApproveByLikes(db, 1), 2));
});
export function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../d1-schema.sql', import.meta.url), 'utf8'));
  try { sqlite.exec(readFileSync(new URL('../migrations/0001_github_ci.sql', import.meta.url), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { sqlite, prepare(sql) {
    const statement = sqlite.prepare(sql);
    let args = [];
    return { bind(...values) { args = values; return this; },
      async first() { return statement.get(...args) ?? null; },
      async all() { return { results: statement.all(...args) }; },
      async run() { return { meta: { changes: Number(statement.run(...args).changes) } }; }
    };
  } };
}
function seed(db, id = 'one', status = 'pending', repo = 'https://github.com/acme/tool') {
  db.sqlite.prepare(`INSERT INTO submissions (id,name,description,languages,tags,githubUrl,author,submittedAt,status) VALUES (?, 'Tool', '', '', '', ?, 'author', '2026-01-01', ?)`).run(id, repo, status);
}
function request(path, body = {}, key = 'test-admin') {
  return new Request('https://portal.test' + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': key }, body: JSON.stringify(body) });
}
const sha = 'a'.repeat(40);
function githubFixture(options = {}) {
  const calls = [];
  const fake = async (input, init) => {
    const url = new URL(input); calls.push({ url, init });
    assert.equal(url.origin, 'https://api.github.com');
    let data;
    if (options.httpError) return Response.json({}, { status: options.httpError });
    if (url.pathname.endsWith('/acme/tool')) data = { private: false, default_branch: 'main' };
    else if (url.pathname.endsWith('/branches/main')) data = { commit: { sha } };
    else if (url.pathname.endsWith('/check-runs')) data = { total_count: 0, check_runs: [] };
    else if (url.pathname.endsWith('/check-suites')) data = { total_count: 0, check_suites: [] };
    else if (url.pathname.endsWith('/statuses')) data = [];
    else if (url.pathname.endsWith('/actions/runs')) data = { total_count: 0, workflow_runs: [] };
    else throw Error('Unexpected fixture URL: ' + url);
    const override = options.respond?.(url, data, calls);
    return Response.json(override ?? data);
  };
  return { fake, calls };
}
async function withGithub(options, callback) {
  const fixture = githubFixture(options);
  const original = globalThis.fetch; globalThis.fetch = fixture.fake;
  try { return await callback(fixture); } finally { globalThis.fetch = original; }
}
function passing(url, data) {
  if (url.pathname.endsWith('/check-runs')) return { total_count: 1, check_runs: [{ id: 1, app: { id: 10 }, name: 'build', head_sha: sha, status: 'completed', conclusion: 'success', html_url: 'https://github.com/acme/tool/actions/runs/1' }] };
  return data;
}
test('manual approval records passing checks for default HEAD and approves', async () => {
  const db = database(); seed(db);
  await withGithub({ respond: passing }, async ({ calls }) => {
    const response = await worker.fetch(request('/api/admin/approve', { id: 'one', verification_status: 'passed' }), { DB: db, ADMIN_KEY: 'test-admin' });
    assert.equal(response.status, 200);
    const row = db.sqlite.prepare('SELECT * FROM submissions').get();
    assert.equal(row.status, 'approved'); assert.equal(row.verification_sha, sha);
    assert.equal(row.verification_status, 'passed');
    assert.ok(calls.length >= 6);
    for (const { init } of calls) assert.equal(init.redirect, 'error');
  });
});
test('manual approval leaves a repository with missing CI pending', async () => {
  const db = database(); seed(db);
  await withGithub({}, async () => {
    const response = await worker.fetch(request('/api/admin/approve', { id: 'one' }), { DB: db, ADMIN_KEY: 'test-admin' });
    assert.equal(response.status, 409);
    assert.equal(db.sqlite.prepare('SELECT status FROM submissions').get().status, 'pending');
  });
});
