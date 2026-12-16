import { Alert } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { SaveEventButton } from '../save-button';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockPush = jest.fn();
const mockMutate = jest.fn();
let mockSignedIn = false;
let mockSaved = false;
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ isAuthenticated: mockSignedIn }) }));
jest.mock('../api', () => ({
  useIsSaved: () => mockSaved,
  useToggleSaved: () => ({ mutate: mockMutate }),
}));
jest.mock('@/ui', () => {
  const { Pressable } = jest.requireActual('react-native');
  return {
    IconButton: ({
      accessibilityLabel,
      onPress,
    }: {
      accessibilityLabel: string;
      onPress: () => void;
    }) => (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        onPress={onPress}
      />
    ),
  };
});

describe('the heart on the event screen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = false;
    mockSaved = false;
  });

  it('asks a guest to sign in instead of saving', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    await render(<SaveEventButton eventId="e1" />);
    await fireEvent.press(screen.getByLabelText('Save this event'));
    expect(alert).toHaveBeenCalledWith(
      'Sign in to save events',
      expect.any(String),
      expect.any(Array),
    );
    // The "Sign in" button goes to the login screen.
    const buttons = alert.mock.calls[0][2] as { text: string; onPress?: () => void }[];
    buttons.find((b) => b.text === 'Sign in')?.onPress?.();
    expect(mockPush).toHaveBeenCalledWith('/(auth)/login');
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('saves for a signed-in person, and removes when already saved', async () => {
    mockSignedIn = true;
    const { rerender } = await render(<SaveEventButton eventId="e1" />);
    await fireEvent.press(screen.getByLabelText('Save this event'));
    expect(mockMutate).toHaveBeenCalledWith({ eventId: 'e1', save: true });

    mockSaved = true;
    await rerender(<SaveEventButton eventId="e1" />);
    await fireEvent.press(screen.getByLabelText('Remove from saved events'));
    expect(mockMutate).toHaveBeenLastCalledWith({ eventId: 'e1', save: false });
  });
});
