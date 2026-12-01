import { describe, it, expect } from 'vitest';
import { friendlyError, errorMessage, isOfflineError, isQuotaError } from '../errors.js';

describe('friendlyError', () => {
  it('explains Firestore quota exhaustion and marks it retryable', () => {
    const r = friendlyError({ code: 'resource-exhausted', message: 'Quota exceeded.' });
    expect(r.kind).toBe('quota');
    expect(r.retryable).toBe(true);
    expect(r.message).toMatch(/quota resets/i);
    expect(isQuotaError({ code: 'resource-exhausted' })).toBe(true);
  });

  it('treats offline/unavailable errors as retryable network failures', () => {
    const r = friendlyError({ code: 'unavailable', message: 'Failed to get documents from server.' });
    expect(r.kind).toBe('offline');
    expect(r.retryable).toBe(true);
    expect(isOfflineError({ code: 'unavailable' })).toBe(true);
  });

  it('maps auth rate limiting to a wait-and-retry message', () => {
    const r = friendlyError({ code: 'auth/too-many-requests' });
    expect(r.kind).toBe('auth');
    expect(r.retryable).toBe(true);
    expect(r.message).toMatch(/wait a few minutes/i);
  });

  it('maps bad credentials without leaking raw Firebase text', () => {
    const r = friendlyError({ code: 'auth/invalid-credential', message: 'Firebase: Error (auth/invalid-credential).' });
    expect(r.kind).toBe('auth');
    expect(r.retryable).toBe(false);
    expect(r.message).toMatch(/incorrect/i);
  });

  it('does not retry permission errors', () => {
    const r = friendlyError({ code: 'permission-denied' });
    expect(r.kind).toBe('permission');
    expect(r.retryable).toBe(false);
  });

  it('falls back to the raw message or provided fallback', () => {
    expect(errorMessage({ message: 'boom' })).toBe('boom');
    expect(errorMessage({}, 'fallback used')).toBe('fallback used');
  });
});
