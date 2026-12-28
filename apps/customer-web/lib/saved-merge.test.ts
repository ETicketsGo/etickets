import { describe, expect, it, vi } from 'vitest';
import { ACCOUNT_SAVED_MAX, mergeLocalIntoAccount } from './saved-merge';

describe('merging the browser hearts into the account', () => {
  it('adds what the account lacks, oldest first, and settles what it already has', async () => {
    const save = vi.fn().mockResolvedValue({});
    const out = await mergeLocalIntoAccount({
      local: ['c', 'b', 'a'], // newest first
      account: ['b', 'z'],
      save,
    });
    expect(save.mock.calls.map((c) => c[0])).toEqual(['a', 'c']);
    // The newest local heart ends up newest on the account.
    expect(out.ids).toEqual(['c', 'a', 'b', 'z']);
    expect(out.settled.sort()).toEqual(['a', 'b', 'c']);
    expect(out.failed).toEqual([]);
  });

  it('does nothing when there is nothing local, and never saves a repeat twice', async () => {
    const save = vi.fn().mockResolvedValue({});
    expect((await mergeLocalIntoAccount({ local: [], account: ['x'], save })).ids).toEqual(['x']);
    await mergeLocalIntoAccount({ local: ['a', 'a'], account: [], save });
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('keeps an id it could not save, so the next sign-in tries again', async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
    const out = await mergeLocalIntoAccount({ local: ['b', 'a'], account: [], save });
    expect(out.failed).toEqual(['a']);
    expect(out.settled).toEqual(['b']);
    expect(out.ids).toEqual(['b']);
  });

  it('stops at the cap and leaves the rest in the browser', async () => {
    const save = vi.fn().mockResolvedValue({});
    const account = Array.from({ length: ACCOUNT_SAVED_MAX - 1 }, (_, i) => `e${i}`);
    const out = await mergeLocalIntoAccount({ local: ['new2', 'new1'], account, save });
    expect(save.mock.calls.map((c) => c[0])).toEqual(['new1']);
    expect(out.overCap).toEqual(['new2']);
    expect(out.ids).toHaveLength(ACCOUNT_SAVED_MAX);
  });
});
