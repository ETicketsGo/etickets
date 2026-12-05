import { act, renderHook } from '@testing-library/react-native';
import { Keyboard } from 'react-native';
import { useKeyboardHeight } from '../use-keyboard-height';

/**
 * Edge-to-edge Android does not resize the window for the keyboard, so screens make room
 * themselves from this height: the refund sheet (PR 555) and checkout's discount code
 * (hidden behind the keyboard on an Android 16 emulator, 2026-12-05).
 */
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Listener = (e: { endCoordinates: { height: number } }) => void;

describe('useKeyboardHeight', () => {
  const listeners = new Map<string, Listener>();
  const removed: string[] = [];

  beforeEach(() => {
    listeners.clear();
    removed.length = 0;
    jest.spyOn(Keyboard, 'addListener').mockImplementation(((event: string, cb: Listener) => {
      listeners.set(event, cb);
      return { remove: () => removed.push(event) };
    }) as unknown as typeof Keyboard.addListener);
  });
  afterEach(() => jest.restoreAllMocks());

  it('follows the keyboard while active', async () => {
    const { result } = await renderHook(() => useKeyboardHeight(true));
    expect(result.current).toBe(0);
    const show = [...listeners.keys()].find((k) => k.endsWith('Show'))!;
    const hide = [...listeners.keys()].find((k) => k.endsWith('Hide'))!;
    await act(async () => listeners.get(show)!({ endCoordinates: { height: 885 } }));
    expect(result.current).toBe(885);
    await act(async () => listeners.get(hide)!({ endCoordinates: { height: 0 } }));
    expect(result.current).toBe(0);
  });

  it('listens to nothing while inactive and cleans up when it stops', async () => {
    const { rerender, result } = await renderHook(
      ({ on }: { on: boolean }) => useKeyboardHeight(on),
      {
        initialProps: { on: false },
      },
    );
    expect(listeners.size).toBe(0);
    await rerender({ on: true });
    expect(listeners.size).toBe(2);
    await rerender({ on: false });
    expect(removed).toHaveLength(2);
    expect(result.current).toBe(0);
  });
});
