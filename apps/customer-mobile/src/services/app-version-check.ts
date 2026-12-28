import AsyncStorage from '@react-native-async-storage/async-storage';
import axios from 'axios';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { create } from 'zustand';
import { env } from './env';
import { decideUpdate, type UpdateDecision } from './app-version';

/**
 * Asks the API whether this build is too old. Never in the way:
 *  - runs in the background after the app is up (nothing waits for it),
 *  - 5 second limit, one try, no retry,
 *  - ANY failure (offline, slow, bad JSON, missing fields) leaves the decision at "none".
 * Plain axios, not the app client: it needs no sign-in and must never trigger a session renewal.
 */

const DISMISSED_KEY = 'etg.update.dismissedVersion';
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 5_000;

/** The installed binary's version (nativeApplicationVersion), else the one in the app config. */
export function installedVersion(): string | null {
  return Constants.nativeAppVersion ?? Constants.expoConfig?.version ?? null;
}

interface UpdateState {
  decision: UpdateDecision;
  set: (d: UpdateDecision) => void;
}
export const useUpdateStore = create<UpdateState>((set) => ({
  decision: { kind: 'none' },
  set: (decision) => set({ decision }),
}));

let lastCheckedAt = 0;
let inFlight = false;

/** Fetch and decide. `force` skips the 6 hour throttle (cold start). Never throws. */
export async function checkForUpdate(force = false, now = Date.now()): Promise<void> {
  if (inFlight) return;
  if (!force && now - lastCheckedAt < CHECK_EVERY_MS) return;
  const platform = Platform.OS;
  if (platform !== 'android' && platform !== 'ios') return;
  inFlight = true;
  try {
    const res = await axios.get(`${env.apiUrl}/public/app-config`, {
      params: { platform },
      timeout: TIMEOUT_MS,
    });
    let dismissed: string | null = null;
    try {
      dismissed = await AsyncStorage.getItem(DISMISSED_KEY);
    } catch {
      dismissed = null;
    }
    lastCheckedAt = now;
    useUpdateStore.getState().set(decideUpdate(installedVersion(), res.data, dismissed));
  } catch {
    // Safe fallback: keep whatever was decided before, add nothing.
  } finally {
    inFlight = false;
  }
}

/** "Not now" on the optional prompt: stay quiet until a newer version is published. */
export async function dismissOptionalUpdate(latestVersion: string): Promise<void> {
  useUpdateStore.getState().set({ kind: 'none' });
  try {
    await AsyncStorage.setItem(DISMISSED_KEY, latestVersion);
  } catch {
    // Not remembered: it may show again next launch. Harmless.
  }
}
