import type { D1Database } from '@cloudflare/workers-types';
import { verifyRepository } from './ci';

// The only approval writer: always re-fetch GitHub, then atomically compare the
// repository and moderation state read before network I/O. Never accept client CI.
export async function verifySubmission(db: D1Database, id: string, token = '', approve = false) {
  const row = await db.prepare('SELECT id, githubUrl, status FROM submissions WHERE id = ?').bind(id).first<any>();
  if (!row) return { ok: false, error: 'not_found', httpStatus: 404 };
  if (approve && row.status !== 'pending') return { ok: false, error: 'not_pending', httpStatus: 409 };
  const verification = await verifyRepository(row.githubUrl, token);
  const status = approve && verification.status === 'passed' ? 'approved' : row.status;
  const saved = await db.prepare(`UPDATE submissions SET status = ?, verification_status = ?, verification_sha = ?, verification_checked_at = ?, verification_reason = ?, verification_details = ? WHERE id = ? AND githubUrl IS ? AND status = ?`).bind(
    status, verification.status, verification.sha, verification.checkedAt, verification.reason,
    JSON.stringify({ checks: verification.checks, statuses: verification.statuses, details: verification.details }), id, row.githubUrl, row.status
  ).run();
  if (!saved.meta.changes) return { ok: false, error: 'submission_changed_retry', httpStatus: 409 };
  if (approve && verification.status !== 'passed') return { ok: false, error: 'github_ci_required', verification, httpStatus: 409 };
  return { ok: true, id, status, verification, httpStatus: 200 };
}

export type SubmissionRow = {
  id: string;
  name: string;
  description: string;
  languages: string; // stored as comma-separated
  tags: string; // stored as comma-separated
  githubUrl: string | null;
  demoUrl: string | null;
  screenshotDataUrl: string | null;
  author: string;
  submittedAt: string;
  status: 'pending' | 'approved' | 'rejected';
  likes?: number;
};

export async function listSubmissionsWithLikes(
  db: D1Database,
  status: string,
  limit = 100
): Promise<(SubmissionRow & { likes: number })[]> {
  const res = await db.prepare(
    `SELECT s.*, COUNT(v.userKey) AS likes
     FROM submissions s
     LEFT JOIN votes v ON s.id = v.submissionId
     WHERE s.status = ?
     GROUP BY s.id
     ORDER BY s.submittedAt DESC
     LIMIT ?`
  ).bind(status, limit).all();

  return (res.results as any[]).map(r => ({
    id: r.id,
    name: r.name,
    description: r.description,
    languages: r.languages,
    tags: r.tags,
    githubUrl: r.githubUrl || null,
    demoUrl: r.demoUrl || null,
    screenshotDataUrl: r.screenshotDataUrl || null,
    author: r.author,
    submittedAt: r.submittedAt,
    status: r.status,
    verification_status: r.verification_status || null,
    verification_sha: r.verification_sha || null,
    verification_checked_at: r.verification_checked_at || null,
    verification_reason: r.verification_reason || null,
    verification_details: r.verification_details ? JSON.parse(r.verification_details) : null,
    likes: Number(r.likes || 0)
  }));
}

export async function listPendingSubmissions(
  db: D1Database,
  limit = 100
): Promise<(SubmissionRow & { likes: number })[]> {
  return listSubmissionsWithLikes(db, 'pending', limit);
}

export async function submissionExists(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare(`SELECT 1 FROM submissions WHERE id = ?`).bind(id).first();
  return !!res;
}

export async function autoApproveByLikes(db: D1Database, threshold: number, token = ''): Promise<number> {
  if (!Number.isFinite(threshold) || threshold < 1) return 0;
  // Two candidates bound GitHub + D1 subrequests below the Worker free-tier cap.
  // Least recently checked first prevents permanently-red entries starving others.
  const candidates = await db.prepare(`SELECT s.id FROM submissions s
    JOIN votes v ON v.submissionId = s.id WHERE s.status = 'pending'
    GROUP BY s.id HAVING COUNT(*) >= ?
    ORDER BY COALESCE(s.verification_checked_at, ''), s.id LIMIT 2`).bind(threshold).all();
  let changed = 0;
  for (const row of candidates.results as any[]) {
    const result = await verifySubmission(db, row.id, token, true);
    if (result.ok) changed++;
  }
  return changed;
}

export const autoApproveByVotes = autoApproveByLikes;

export async function upsertLike(db: D1Database, submissionId: string, userKey: string): Promise<void> {
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT OR IGNORE INTO votes (submissionId, userKey, createdAt) VALUES (?, ?, ?)`
  ).bind(submissionId, userKey, now).run();
}

export const upsertVote = upsertLike;

export async function likeCount(db: D1Database, submissionId: string): Promise<number> {
  const res = await db.prepare(
    `SELECT COUNT(*) AS c FROM votes WHERE submissionId = ?`
  ).bind(submissionId).first<{ c: number }>();
  return Number((res as any)?.c ?? 0);
}

export const voteCount = likeCount;

export async function setSubmissionStatus(
  db: D1Database,
  id: string,
  status: 'rejected' | 'pending'
): Promise<boolean> {
  if (status !== 'rejected' && status !== 'pending') throw new Error('Use verified approval');
  const res = await db.prepare(
    `UPDATE submissions SET status = ? WHERE id = ?`
  ).bind(status, id).run();
  return ((res.meta as any)?.changes ?? 0) > 0;
}

export async function deleteSubmission(db: D1Database, id: string): Promise<boolean> {
  await db.prepare(`DELETE FROM votes WHERE submissionId = ?`).bind(id).run();
  const res = await db.prepare(`DELETE FROM submissions WHERE id = ?`).bind(id).run();
  return ((res.meta as any)?.changes ?? 0) > 0;
}

export async function cleanQaSubmissions(db: D1Database): Promise<number> {
  await db.prepare(
    `DELETE FROM votes WHERE submissionId IN (
       SELECT id FROM submissions
       WHERE id LIKE 'sub_qa_%'
          OR (id LIKE 'local_%' AND name LIKE 'QA TEST%')
          OR tags LIKE '%qa-test%'
          OR description LIKE '%Automated QA test%'
     )`
  ).run();

  const res = await db.prepare(
    `DELETE FROM submissions
     WHERE id LIKE 'sub_qa_%'
        OR (id LIKE 'local_%' AND name LIKE 'QA TEST%')
        OR tags LIKE '%qa-test%'
        OR description LIKE '%Automated QA test%'`
  ).run();

  return (res.meta as any)?.changes ?? 0;
}
