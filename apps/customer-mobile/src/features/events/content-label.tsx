import { View } from 'react-native';
import { t, useLocale } from '@/i18n';
import { Text } from '@/ui';

/**
 * The storefront's "Sample event" / "Test event" pill (QA's seeded catalogue, the API's
 * `contentLabel`). Outlined, never a fill: it is a caveat, not a status.
 */
export function contentLabelText(label: string | null | undefined): string | null {
  switch (label?.toUpperCase()) {
    case 'DEMO':
      return t('common.contentLabel.DEMO');
    case 'TEST':
      return t('common.contentLabel.TEST');
    default:
      return null;
  }
}

export function ContentLabelPill({
  label,
  onStage = false,
  centered = false,
}: {
  label: string | null | undefined;
  onStage?: boolean;
  centered?: boolean;
}) {
  useLocale();
  const text = contentLabelText(label);
  if (!text) return null;
  return (
    <View
      style={{ minHeight: 22 }}
      className={`justify-center ${centered ? 'self-center' : 'self-start'} rounded-full border px-2 ${
        onStage ? 'border-stage-line-strong' : 'border-border-strong'
      }`}
    >
      <Text variant="meta" tone={onStage ? 'onStage2' : 'secondary'} className="font-medium">
        {text}
      </Text>
    </View>
  );
}
