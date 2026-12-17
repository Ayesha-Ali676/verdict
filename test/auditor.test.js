/**
 * Auditor Agent, model layer and verify() error handling tests.
 * OWNER: Tayyab
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditWithRules, stemsOf } from '../src/agents/auditorRules.js';
import { runAuditorAgent, trimFilesForModel } from '../src/agents/auditorAgent.js';
import { callModel, parseModelJson, setAskModel } from '../src/agents/model.js';
import { verify } from '../src/agents/verify.js';
import { validate } from '../src/shared/schema.js';

function load(...parts) {
  return JSON.parse(readFileSync(join(process.cwd(), ...parts), 'utf8'));
}

const sample = load('src', 'shared', 'fixtures', 'context.sample.json');
const sampleClaims = sample.issue.acceptanceCriteria.map((text, i) => ({ id: `c${i + 1}`, text }));

afterEach(() => {
  delete process.env.VERDICT_AI;
  setAskModel(null);
});

describe('Auditor rules on the demo ticket (PROJ-12)', () => {
  const results = auditWithRules(sampleClaims, sample);
  const byId = Object.fromEntries(results.map((r) => [r.id, r]));

  it('catches the lockout claim: threshold 10 instead of 5, and the weakened test', () => {
    expect(byId.c1.verdict).toBe('Contradicted');
    const notes = byId.c1.evidence.map((e) => e.note).join('\n');
    expect(notes).toMatch(/MAX_ATTEMPTS is set to 10 in src\/auth\/lockout\.js, but the requirement says 5$/m);
    expect(notes).toMatch(/Test weakened in test\/auth\/lockout\.test\.js/);
    expect(notes).toMatch(/adjust threshold test to pass CI/);
  });

  it('links evidence to the PR file and the commit', () => {
    const urls = byId.c1.evidence.map((e) => e.url);
    expect(urls).toContain('https://bitbucket.org/verdict-demo/auth-service/pull-requests/42#chg-src/auth/lockout.js');
    expect(urls).toContain('https://bitbucket.org/verdict-demo/auth-service/commits/e4f5g6h');
  });

  it('does not blame unrelated claims for the weakened test', () => {
    expect(byId.c3.verdict).toBe('Unverified'); // reset counter: no code or test for it
    expect(byId.c4.verdict).toBe('Unverified'); // audit log: "locked" must not match "lockout"
  });

  it('says what is missing for unproven claims', () => {
    expect(byId.c4.evidence.at(-1).note).toBe('No code change or test in this PR matches this requirement');
  });

  it('returns schema-shaped claims', () => {
    for (const r of results) {
      expect(typeof r.skepticNote).toBe('string');
      for (const e of r.evidence) {
        expect(typeof e.url).toBe('string');
        expect(typeof e.note).toBe('string');
      }
    }
  });
});

describe('Auditor rules on gold cases', () => {
  it('verifies the clean PR (case 01)', () => {
    const gold = load('test', 'gold', 'cases', 'case-01-pass.json');
    const claims = gold.context.issue.acceptanceCriteria.map((text, i) => ({ id: `c${i + 1}`, text }));
    const [result] = auditWithRules(claims, gold.context);
    expect(result.verdict).toBe('Verified');
    expect(result.evidence.some((e) => e.type === 'test')).toBe(true);
  });

  it('marks every claim Unverified when no PR is linked (case 03)', () => {
    const gold = load('test', 'gold', 'cases', 'case-03-missing-pr.json');
    const claims = gold.context.issue.acceptanceCriteria.map((text, i) => ({ id: `c${i + 1}`, text }));
    const results = auditWithRules(claims, gold.context);
    expect(results.map((r) => r.verdict)).toEqual(['Unverified', 'Unverified']);
    expect(results[0].evidence[0].note).toMatch(/No pull request/);
  });
});

describe('Auditor rules edge cases', () => {
  const claim = [{ id: 'c1', text: 'API returns HTTP 429 when rate limit is exceeded' }];
  const files = [
    { path: 'src/rateLimit.js', patch: '+ return res.status(429).json({ error: "rate_limited" });' },
    { path: 'test/rateLimit.test.js', patch: '+ expect(res.status).toBe(429);' },
  ];

  it('does not verify a claim when the test run has failures', () => {
    const [r] = auditWithRules(claim, { pullRequest: { url: 'u', changedFiles: files, testResults: { failed: 2, summary: '3 passed, 2 failed' } } });
    expect(r.verdict).toBe('Unverified');
    expect(r.evidence.at(-1).note).toMatch(/2 failing/);
  });

  it('flags a skipped test as weakened', () => {
    const skipped = [files[0], { path: 'test/rateLimit.test.js', patch: '- it("returns 429", () => { expect(res.status).toBe(429); });\n+ it.skip("returns 429", () => {});' }];
    const [r] = auditWithRules(claim, { pullRequest: { url: 'u', changedFiles: skipped } });
    expect(r.verdict).toBe('Contradicted');
  });

  it('handles a PR whose code changes could not be read', () => {
    const [r] = auditWithRules(claim, { pullRequest: { url: 'u', changedFiles: [] } });
    expect(r.verdict).toBe('Unverified');
    expect(r.evidence[0].note).toMatch(/could not be read/);
  });

  describe('does not raise false alarms on correct code', () => {
    const lockClaim = [{ id: 'c1', text: 'Lock the account after 5 failed attempts' }];
    const lockTest = { path: 'test/lockout.test.js', patch: '+ expect(res.status).toBe(423);' };
    const verdictOf = (claims, changedFiles) =>
      auditWithRules(claims, { pullRequest: { url: 'u', changedFiles, testResults: { failed: 0 } } })[0].verdict;

    it('ignores loop counters like "let attempt = 0"', () => {
      const code = { path: 'src/lockout.js', patch: '+ const MAX_ATTEMPTS = 5;\n+ for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {' };
      expect(verdictOf(lockClaim, [code, lockTest])).toBe('Verified');
    });

    it('ignores ordinary object fields like "retryAfter: 60"', () => {
      const claims = [{ id: 'c1', text: 'API returns HTTP 429 with Retry-After header' }];
      const code = { path: 'src/rateLimit.js', patch: '+ return res.status(429).set({ retryAfter: 60 });' };
      const test = { path: 'test/rateLimit.test.js', patch: '+ expect(res.status).toBe(429);' };
      expect(verdictOf(claims, [code, test])).toBe('Verified');
    });

    it('accepts the same amount in another unit (15 minutes = 900000 ms)', () => {
      const claims = [{ id: 'c1', text: 'Lock the account for 15 minutes' }];
      const code = { path: 'src/lockout.js', patch: '+ const LOCK_MINUTES_MS = 900000;' };
      expect(verdictOf(claims, [code, lockTest])).toBe('Verified');
    });

    it('does not call a stricter test rewrite "weakened"', () => {
      const code = { path: 'src/lockout.js', patch: '+ const MAX_ATTEMPTS = 5;' };
      const test = { path: 'test/lockout.test.js', patch: '- expect(res.ok).toBe(false);\n- expect(res.status).toBe(423);\n+ expect(res).toMatchObject({ ok: false, status: 423 });' };
      expect(verdictOf(lockClaim, [code, test])).toBe('Verified');
    });

    it('still catches a wrong setting written as const camelCase', () => {
      const code = { path: 'src/lockout.js', patch: '+ const maxAttempts = 10;' };
      expect(verdictOf(lockClaim, [code, lockTest])).toBe('Contradicted');
    });

    it('still catches a test whose checks were all deleted', () => {
      const code = { path: 'src/lockout.js', patch: '+ const MAX_ATTEMPTS = 5;' };
      const test = { path: 'test/lockout.test.js', patch: '- expect(res.status).toBe(423);' };
      expect(verdictOf(lockClaim, [code, test])).toBe('Contradicted');
    });
  });

  it('splits code names into words', () => {
    expect([...stemsOf('MAX_ATTEMPTS setHeader')]).toEqual(['attempt', 'set', 'header']);
  });
});

describe('Auditor with AI switched on', () => {
  it('lets the AI upgrade a claim the rules could not prove', async () => {
    process.env.VERDICT_AI = 'forge-llm';
    setAskModel(async () => JSON.stringify([{ id: 'c3', verdict: 'Verified', evidence: [{ type: 'test', path: 'test/auth/lockout.test.js', note: 'reset covered' }] }]));
    const results = await runAuditorAgent(sampleClaims, sample);
    expect(results[2].verdict).toBe('Verified');
    expect(results[2].evidence[0].note).toBe('AI: reset covered');
  });

  it('never lets the AI overrule a Contradicted finding, and ignores invalid verdicts', async () => {
    process.env.VERDICT_AI = 'forge-llm';
    setAskModel(async () => JSON.stringify([{ id: 'c1', verdict: 'Verified' }, { id: 'c4', verdict: 'Probably' }]));
    const results = await runAuditorAgent(sampleClaims, sample);
    expect(results[0].verdict).toBe('Contradicted');
    expect(results[3].verdict).toBe('Unverified');
  });

  it('falls back to rules when the AI keeps failing', async () => {
    process.env.VERDICT_AI = 'forge-llm';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setAskModel(async () => 'not json at all');
    const results = await runAuditorAgent(sampleClaims, sample);
    expect(results.map((r) => r.verdict)).toEqual(['Contradicted', 'Unverified', 'Unverified', 'Unverified']);
  });

  it('keeps test files first when cutting big diffs', () => {
    const out = trimFilesForModel([{ path: 'src/a.js', patch: 'x'.repeat(50) }, { path: 'test/a.test.js', patch: '- expect(1)' }], 20);
    expect(out[0].path).toBe('test/a.test.js');
    expect(out[1].patch).toMatch(/cut to fit/);
  });
});

describe('model layer', () => {
  it('reads JSON wrapped in ```json fences', () => {
    expect(parseModelJson('Sure:\n```json\n[{"id":"c1"}]\n```')).toEqual([{ id: 'c1' }]);
  });

  it('retries after bad JSON, then succeeds', async () => {
    let calls = 0;
    const askModel = async () => (++calls < 3 ? 'oops' : '{"ok":true}');
    await expect(callModel('p', {}, { askModel })).resolves.toEqual({ ok: true });
    expect(calls).toBe(3);
  });

  it('times out a slow model', async () => {
    const askModel = () => new Promise((r) => setTimeout(() => r('{}'), 200));
    await expect(callModel('p', {}, { askModel, timeoutMs: 20, tries: 1 })).rejects.toThrow(/timed out/);
  });

  it('refuses to call when no model is connected', async () => {
    await expect(callModel('p', {})).rejects.toThrow(/No AI model/);
  });
});

describe('verify() end to end', () => {
  it('runs the demo ticket to a blocked, schema-valid verdict', async () => {
    const verdict = await verify(sample, { issueKey: 'PROJ-12', runId: 'run-demo' });
    expect(validate(verdict).valid).toBe(true);
    expect(verdict.status).toBe('done');
    expect(verdict.gate).toBe('block');
    expect(verdict.claims[0].verdict).toBe('Contradicted');
  });

  it('returns a schema-valid error verdict instead of crashing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { issue: { key: 'PROJ-1', acceptanceCriteria: ['x'] }, pullRequest: { changedFiles: 'not a list' } };
    Object.defineProperty(broken.pullRequest, 'changedFiles', { get() { throw new Error('boom'); } });
    const verdict = await verify(broken, { issueKey: 'PROJ-1', runId: 'run-err' });
    expect(verdict.status).toBe('error');
    expect(verdict.error).toMatch(/boom/);
    expect(verdict.specDefects).toEqual([]);
    expect(validate(verdict).valid).toBe(true);
  });
});
