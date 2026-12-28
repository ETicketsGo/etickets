import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  savedEventsList: vi.fn(),
  saveEventToAccount: vi.fn(),
  removeSavedEventFromAccount: vi.fn(),
}));
const token = vi.hoisted(() => ({ access: null as string | null }));
vi.mock('@/lib/api', () => ({ api, tokenStore: token }));

const card = (id: string) => ({ id, title: id }) as never;

function stubBrowser(initial: string[]) {
  const store = new Map<string, string>();
  store.set('etg_saved', JSON.stringify(initial.map((id) => ({ id, title: id }))));
  vi.stubGlobal('window', {});
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  });
  return store;
}

async function load() {
  vi.resetModules();
  return import('./saved');
}

beforeEach(() => {
  vi.clearAllMocks();
  token.access = null;
});

describe('saved events: guest', () => {
  it('keeps the list in the browser and never calls the account', async () => {
    stubBrowser([]);
    const saved = await load();
    expect(saved.toggleSaved(card('e1'))).toBe(true);
    expect(saved.isSaved('e1')).toBe(true);
    expect(saved.toggleSaved(card('e1'))).toBe(false);
    await saved.ensureAccountSaved();
    expect(api.savedEventsList).not.toHaveBeenCalled();
    expect(api.saveEventToAccount).not.toHaveBeenCalled();
  });
});

describe('saved events: signed in', () => {
  it('merges the browser list into the account once, then clears it from the browser', async () => {
    const store = stubBrowser(['b', 'a']);
    token.access = 'token';
    api.savedEventsList.mockResolvedValue({ data: [{ eventId: 'z', savedAt: '' }], max: 200 });
    api.saveEventToAccount.mockResolvedValue({});
    const saved = await load();

    await saved.ensureAccountSaved();
    await saved.ensureAccountSaved();

    expect(api.savedEventsList).toHaveBeenCalledTimes(1);
    expect(api.saveEventToAccount.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
    expect(saved.savedIds()).toEqual(['b', 'a', 'z']);
    expect(JSON.parse(store.get('etg_saved') ?? '[]')).toEqual([]);
  });

  it('toggles on the account, and puts the heart back if the account refuses', async () => {
    stubBrowser([]);
    token.access = 'token';
    api.savedEventsList.mockResolvedValue({ data: [], max: 200 });
    api.saveEventToAccount.mockRejectedValue(new Error('nope'));
    const saved = await load();
    await saved.ensureAccountSaved();

    expect(saved.toggleSaved(card('e1'))).toBe(true);
    expect(saved.isSaved('e1')).toBe(true);
    await vi.waitFor(() => expect(saved.isSaved('e1')).toBe(false));
  });

  it('keeps the browser list when the account cannot be read', async () => {
    const store = stubBrowser(['a']);
    token.access = 'token';
    api.savedEventsList.mockRejectedValue(new Error('offline'));
    const saved = await load();
    await saved.ensureAccountSaved();
    expect(JSON.parse(store.get('etg_saved') ?? '[]')).toHaveLength(1);
    expect(saved.savedIds()).toEqual(['a']);
  });
});
