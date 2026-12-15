/**
 * Fake verify tests.
 * OWNER: Tayyab
 */

import { afterEach, describe, expect, it } from 'vitest';
import { fakeVerify, isFakeMode, pickFixtureName } from '../src/agents/fakeVerify.js';
import { verify } from '../src/agents/verify.js';
import { validate } from '../src/shared/schema.js';

afterEach(() => {
  delete process.env.VERDICT_FAKE;
});

describe('fakeVerify', () => {
  it('gives the known demo keys their own example answer', () => {
    expect(pickFixtureName('PROJ-10')).toBe('pass');
    expect(pickFixtureName('PROJ-12')).toBe('contradicted');
    expect(pickFixtureName('PROJ-19')).toBe('specdefect');
  });

  it('always gives the same answer for the same key', () => {
    expect(pickFixtureName('ABC-7')).toBe(pickFixtureName('ABC-7'));
  });

  it('spreads other keys over all 3 answers', () => {
    const names = new Set(['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6'].map(pickFixtureName));
    expect(names.size).toBe(3);
  });

  it('returns a schema-valid verdict with the real issue key and run id', async () => {
    const verdict = await fakeVerify({}, { issueKey: 'DEMO-5', runId: 'run-abc' });
    expect(validate(verdict).valid).toBe(true);
    expect(verdict.issueKey).toBe('DEMO-5');
    expect(verdict.runId).toBe('run-abc');
  });

  it('falls back to the issue key inside the context', async () => {
    const verdict = await fakeVerify({ issue: { key: 'PROJ-12' } }, { runId: 'run-1' });
    expect(verdict.issueKey).toBe('PROJ-12');
    expect(verdict.gate).toBe('block');
  });

  it('never changes the shared example data', async () => {
    const a = await fakeVerify({}, { issueKey: 'PROJ-12', runId: 'run-1' });
    a.claims[0].verdict = 'Verified';
    const b = await fakeVerify({}, { issueKey: 'PROJ-12', runId: 'run-2' });
    expect(b.claims[0].verdict).toBe('Contradicted');
  });
});

describe('VERDICT_FAKE switch', () => {
  it('is off by default', () => {
    expect(isFakeMode()).toBe(false);
  });

  it('makes verify() return the fake answer when set to true', async () => {
    process.env.VERDICT_FAKE = 'true';
    const verdict = await verify({}, { issueKey: 'PROJ-19', runId: 'run-9' });
    expect(verdict.gate).toBe('block');
    expect(verdict.specDefects.length).toBeGreaterThan(0);
    expect(verdict.runId).toBe('run-9');
  });
});
