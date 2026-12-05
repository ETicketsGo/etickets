import { useEffect, useState } from 'react';
import { Keyboard, Platform } from 'react-native';

/**
 * Height of the on-screen keyboard while `active`, else 0.
 *
 * Under Android's edge-to-edge layout (enforced for apps targeting Android 15+) the window
 * is NOT resized for the keyboard, so `adjustResize`, `automaticallyAdjustKeyboardInsets`
 * (iOS only) and a KeyboardAvoidingView without a behaviour do nothing. Anything near the
 * bottom of a screen sits behind the keyboard unless the screen makes room itself.
 *  - Refund sheet (a Modal): found on a physical phone, PR 555.
 *  - Checkout's discount code: found on an Android 16 emulator, 2026-12-05.
 * iOS never resizes for the keyboard either.
 */
export function useKeyboardHeight(active = true): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!active) return;
    const show = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hide = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const subs = [
      Keyboard.addListener(show, (e) => setHeight(e.endCoordinates.height)),
      Keyboard.addListener(hide, () => setHeight(0)),
    ];
    return () => {
      subs.forEach((s) => s.remove());
      setHeight(0);
    };
  }, [active]);
  return height;
}
