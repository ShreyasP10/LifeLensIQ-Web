import { describe, it, expect, beforeEach } from 'vitest';
import {
  startOfMonth,
  putLocalEvents,
  getLocalHistory,
  getLocalIds,
  deleteLocalEvent,
  clearLocalUser,
  getSyncMeta,
  setSyncMeta,
} from '../local-history.js';

// No IndexedDB in the test environment, so these exercise the in-memory
// fallback, which shares the public API with the IndexedDB backend.

const ev = (id, ts) => ({ id, ts, endTs: ts + 60000, durationSeconds: 60, domain: 'example.com', category: 'Study' });
const DEC_1_2026 = new Date(2026, 11, 1).getTime();

describe('startOfMonth', () => {
  it('returns local midnight on the 1st (a number, not a Date)', () => {
    const mid = new Date(2026, 10, 17, 15, 30).getTime();
    const start = startOfMonth(mid);
    expect(typeof start).toBe('number');
    expect(start).toBe(new Date(2026, 10, 1).getTime());
  });

  it('is stable on the 1st itself and across the year boundary', () => {
    expect(startOfMonth(DEC_1_2026)).toBe(DEC_1_2026);
    expect(startOfMonth(new Date(2027, 0, 1, 0, 0, 1).getTime())).toBe(new Date(2027, 0, 1).getTime());
  });
});

describe('local history store', () => {
  beforeEach(async () => {
    await clearLocalUser('u1');
    await clearLocalUser('u2');
  });

  it('serves only events before the cutoff, for that user only', async () => {
    await putLocalEvents('u1', [
      ev('aug', new Date(2026, 7, 5).getTime()),
      ev('nov', new Date(2026, 10, 30).getTime()),
      ev('dec', DEC_1_2026 + 1000),
    ]);
    await putLocalEvents('u2', [ev('other', new Date(2026, 8, 1).getTime())]);

    const history = await getLocalHistory('u1', DEC_1_2026);
    expect(history.map((e) => e.id).sort()).toEqual(['aug', 'nov']);
    expect(history[0]).not.toHaveProperty('_key');
    expect(history[0]).not.toHaveProperty('__uid');
  });

  it('tracks stored ids and supports delete + clear', async () => {
    await putLocalEvents('u1', [ev('a', 1000), ev('a', 1000), ev('b', 2000)]);
    expect([...(await getLocalIds('u1'))].sort()).toEqual(['a', 'b']);

    await deleteLocalEvent('u1', 'a');
    expect([...(await getLocalIds('u1'))]).toEqual(['b']);

    await clearLocalUser('u1');
    expect(await getLocalIds('u1')).toEqual(new Set());
    expect(await getLocalHistory('u1', Infinity)).toEqual([]);
  });

  it('round-trips the sync meta used for resumable backfill', async () => {
    expect(await getSyncMeta('u1')).toBeNull();
    await setSyncMeta('u1', { doneFor: 111, targetBefore: 222, nextBefore: 333 });
    const meta = await getSyncMeta('u1');
    expect(meta.doneFor).toBe(111);
    expect(meta.targetBefore).toBe(222);
    expect(meta.nextBefore).toBe(333);

    await clearLocalUser('u1');
    expect(await getSyncMeta('u1')).toBeNull();
  });

  it('ignores empty/invalid input', async () => {
    await expect(putLocalEvents('u1', [])).resolves.toBe(0);
    await expect(putLocalEvents('u1', [null, {}, { ts: 5 }])).resolves.toBe(0);
    await expect(getLocalHistory('', 100)).resolves.toEqual([]);
  });
});
