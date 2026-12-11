// GitHub-reported CI only: never fetch or execute submitted repository code.
export type Verification = {
  status: 'passed' | 'blocked' | 'missing' | 'unavailable' | 'invalid';
  sha: string | null;
  checkedAt: string;
  reason: string;
  checks: number;
  statuses: number;
  details: { name: string; state: string; url: string | null }[];
};

export function parseRepository(input: unknown): { owner: string; name: string; url: string } | null {
  if (typeof input !== 'string') return null;
  // Match the ORIGINAL string; URL() would silently repair dot paths/backslashes.
  const match = /^(?:https:\/\/github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9_.-]{1,100})\/?$/.exec(input);
  if (!match) return null;
  const owner = match[1], name = match[2].replace(/\.git$/, '');
  if (!name || name === '.' || name === '..' || owner.includes('--')) return null;
  return { owner, name, url: `https://github.com/${owner}/${name}` };
}

const MAX_PAGES = 2;
const PAGE_SIZE = 100;
const validSha = (sha: unknown): sha is string => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha);
function safeLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password && !url.port ? url.href : null;
  } catch { return null; }
}

export async function verifyRepository(input: unknown, token = ''): Promise<Verification> {
  const result: Verification = { status: 'unavailable', sha: null, checkedAt: new Date().toISOString(), reason: 'github_unavailable', checks: 0, statuses: 0, details: [] };
  const repo = parseRepository(input);
  if (!repo) return { ...result, status: 'invalid', reason: 'invalid_github_repository' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  async function get(path: string): Promise<any> {
    const response = await fetch('https://api.github.com' + path, {
      redirect: 'error', signal: controller.signal,
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'aicreateappnews-backend', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}) }
    });
    if (!response.ok) throw new Error('github_unavailable');
    return response.json();
  }
  async function head(): Promise<string> {
    const repository = await get(base);
    if (repository.private !== false || typeof repository.default_branch !== 'string' || !repository.default_branch) throw new Error('github_unavailable');
    const branch = await get(`${base}/branches/${encodeURIComponent(repository.default_branch)}`);
    if (!validSha(branch?.commit?.sha)) throw new Error('malformed_github_response');
    return branch.commit.sha;
  }
  // Never follow GitHub-provided links. Build bounded pagination on our fixed host.
  async function pages(path: string, field?: string): Promise<any[]> {
    const rows: any[] = [];
    const ids = new Set<number>();
    let total: number | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await get(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE_SIZE}&page=${page}`);
      const items = field ? data?.[field] : data;
      if (!Array.isArray(items) || items.length > PAGE_SIZE) throw new Error('malformed_github_response');
      if (field) {
        if (!Number.isSafeInteger(data.total_count) || data.total_count < 0 || data.total_count > MAX_PAGES * PAGE_SIZE || (total !== undefined && total !== data.total_count)) throw new Error('incomplete_github_results');
        total = data.total_count;
      }
      for (const item of items) {
        if (!Number.isSafeInteger(item?.id) || item.id <= 0 || ids.has(item.id)) throw new Error('incomplete_github_results');
        ids.add(item.id);
      }
      rows.push(...items);
      if (field && rows.length === total) return rows;
      if (items.length < PAGE_SIZE) {
        if (field) throw new Error('incomplete_github_results');
        return rows;
      }
    }
    throw new Error('incomplete_github_results');
  }
  try {
    const sha = result.sha = await head();
    const runs = await pages(`${base}/commits/${sha}/check-runs?filter=all`, 'check_runs');
    const statuses = await pages(`${base}/commits/${sha}/statuses`);
    const suites = await pages(`${base}/commits/${sha}/check-suites`, 'check_suites');
    const workflows = await pages(`${base}/actions/runs?head_sha=${sha}`, 'workflow_runs');
    const latestRuns = new Map<string, any>();
    const latestStatuses = new Map<string, any>();
    for (const run of runs) {
      if (!Number.isSafeInteger(run?.id) || !Number.isSafeInteger(run?.app?.id) || typeof run?.name !== 'string' || !run.name || run.head_sha !== sha) throw new Error('malformed_github_response');
      const key = `${run.app.id}:${run.name}`;
      if (!latestRuns.has(key) || run.id > latestRuns.get(key).id) latestRuns.set(key, run);
    }
    for (const status of statuses) {
      if (!Number.isSafeInteger(status?.id) || typeof status?.context !== 'string' || !status.context) throw new Error('malformed_github_response');
      if (!latestStatuses.has(status.context) || status.id > latestStatuses.get(status.context).id) latestStatuses.set(status.context, status);
    }
    result.checks = latestRuns.size; result.statuses = latestStatuses.size;
    result.details = [
      ...[...latestRuns.values()].map(r => ({ name: r.name.slice(0, 200), state: r.status === 'completed' ? String(r.conclusion).slice(0, 40) : String(r.status).slice(0, 40), url: safeLink(r.html_url) })),
      ...[...latestStatuses.values()].map(s => ({ name: s.context.slice(0, 200), state: String(s.state).slice(0, 40), url: safeLink(s.target_url) }))
    ];
    const allSuccess = [...latestRuns.values()].every(r => r.status === 'completed' && r.conclusion === 'success') &&
      [...latestStatuses.values()].every(s => s.state === 'success') &&
      [...suites, ...workflows].every(s => s?.head_sha === sha && s.status === 'completed' && s.conclusion === 'success');
    if (!allSuccess) return { ...result, status: 'blocked', reason: 'checks_not_successful' };
    if (!result.checks && !result.statuses) return { ...result, status: 'missing', reason: 'no_checks_or_statuses' };
    // Re-resolve default branch as well as SHA to detect a moving HEAD.
    if (await head() !== sha) return { ...result, status: 'blocked', reason: 'head_changed_retry' };
    return { ...result, status: 'passed', reason: 'github_checks_passed' };
  } catch (error) {
    const reason = error instanceof Error && ['incomplete_github_results', 'malformed_github_response'].includes(error.message) ? error.message : 'github_unavailable';
    return { ...result, status: 'unavailable', reason };
  } finally { clearTimeout(timer); }
}
