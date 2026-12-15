import axios from 'axios';

jest.mock('axios');
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn().mockResolvedValue(null), setItem: jest.fn() },
}));
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { nativeAppVersion: '1.0.0', expoConfig: { version: '1.0.0', extra: {} } },
}));

import { checkForUpdate, CHECK_EVERY_MS, useUpdateStore } from '../app-version-check';

const get = axios.get as jest.Mock;
const body = {
  minimumSupportedVersion: '1.1.0',
  latestVersion: '1.2.0',
  storeUrl: 'https://play.google.com/store/apps/details?id=x',
  mandatoryEnabled: true,
};

describe('checkForUpdate', () => {
  beforeEach(() => {
    get.mockReset();
    useUpdateStore.getState().set({ kind: 'none' });
  });

  it('blocks an old build, with a 5 second limit', async () => {
    get.mockResolvedValue({ data: body });
    await checkForUpdate(true, 1);
    expect(useUpdateStore.getState().decision.kind).toBe('blocked');
    expect(get.mock.calls[0][1]).toMatchObject({ timeout: 5000 });
  });

  it('leaves the app alone when the request fails', async () => {
    get.mockRejectedValue(new Error('timeout of 5000ms exceeded'));
    await expect(checkForUpdate(true, 2)).resolves.toBeUndefined();
    expect(useUpdateStore.getState().decision.kind).toBe('none');
  });

  it('leaves the app alone on garbage', async () => {
    get.mockResolvedValue({ data: '<html>' });
    await checkForUpdate(true, 3);
    expect(useUpdateStore.getState().decision.kind).toBe('none');
  });

  it('does not ask again within 6 hours unless forced', async () => {
    get.mockResolvedValue({ data: body });
    const t = 10_000_000_000;
    await checkForUpdate(true, t);
    await checkForUpdate(false, t + 60_000);
    expect(get).toHaveBeenCalledTimes(1);
    await checkForUpdate(false, t + CHECK_EVERY_MS + 1);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
