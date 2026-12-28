import { Pressable, View } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { Ionicons } from '@expo/vector-icons';
import { Text } from '@/ui';
import { palette } from '@/theme';
import { legalUrl } from '@/services/legal';
import { SMS_CONSENT_STATEMENT } from './sms-consent';

/** "See our Terms & Conditions and Privacy Policy." as on the website, each opening in the browser. */
export function SmsConsentLinks() {
  const open = (doc: 'terms' | 'privacy') => () => void WebBrowser.openBrowserAsync(legalUrl(doc));
  return (
    <Text variant="meta" tone="secondary">
      See our{' '}
      <Text variant="meta" className="underline" accessibilityRole="link" onPress={open('terms')}>
        Terms &amp; Conditions
      </Text>{' '}
      and{' '}
      <Text variant="meta" className="underline" accessibilityRole="link" onPress={open('privacy')}>
        Privacy Policy
      </Text>
      .
    </Text>
  );
}

/**
 * The sign-up checkbox with the registered wording beside it. OPTIONAL, OFF BY DEFAULT, and its
 * own question (separate from the terms and from marketing). The disclosure sits with the
 * control so nobody agrees to text they have not read.
 */
export function SmsConsentDisclosure({
  checked,
  onChange,
  disabled = false,
}: {
  checked: boolean;
  onChange?: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <View className="gap-3 rounded-card border border-border bg-background-surface p-4">
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked, disabled }}
        accessibilityLabel={SMS_CONSENT_STATEMENT}
        disabled={disabled}
        onPress={() => onChange?.(!checked)}
        className="flex-row items-start gap-3"
        testID="sms-consent-checkbox"
      >
        <Ionicons
          name={checked ? 'checkbox' : 'square-outline'}
          size={24}
          color={disabled ? palette.borderStrong : palette.text}
        />
        <Text variant="meta" tone="secondary" className="flex-1">
          {SMS_CONSENT_STATEMENT}
        </Text>
      </Pressable>
      <SmsConsentLinks />
    </View>
  );
}
