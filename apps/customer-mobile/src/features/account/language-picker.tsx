import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ListRow, Sheet, Text } from '@/ui';
import { palette } from '@/theme';
import { setLanguagePreference, useLanguageStore, useT, type LanguagePreference } from '@/i18n';

/**
 * Language names are never translated: a picker lists endonyms, because the person who needs
 * it may not read the current language (same rule as the website's language switcher).
 */
const ENDONYM = { en: 'English', 'fr-CA': 'Français (Canada)' } as const;

/** The Account row and its sheet: Automatic / English / Français (Canada). Applies at once. */
export function LanguageRow() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const preference = useLanguageStore((s) => s.preference);
  const locale = useLanguageStore((s) => s.locale);

  const options: { value: LanguagePreference; label: string }[] = [
    { value: 'auto', label: t('mobile.language.auto') },
    { value: 'en', label: ENDONYM.en },
    { value: 'fr-CA', label: ENDONYM['fr-CA'] },
  ];
  const current = preference === 'auto' ? t('mobile.language.auto') : ENDONYM[preference];

  return (
    <>
      <ListRow
        label={t('mobile.language.title')}
        value={preference === 'auto' ? `${current} (${ENDONYM[locale]})` : current}
        accessibilityHint={t('mobile.language.autoHint')}
        onPress={() => setOpen(true)}
      />
      <Sheet visible={open} onClose={() => setOpen(false)} title={t('mobile.language.title')}>
        <View className="gap-1 pb-2">
          {options.map((o) => {
            const selected = o.value === preference;
            return (
              <Pressable
                key={o.value}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                accessibilityLabel={o.label}
                onPress={() => {
                  setLanguagePreference(o.value);
                  setOpen(false);
                }}
                className="min-h-[48px] flex-row items-center justify-between rounded-control px-2 active:bg-sunken"
              >
                <Text variant="body">{o.label}</Text>
                {selected ? <Ionicons name="checkmark" size={20} color={palette.text} /> : null}
              </Pressable>
            );
          })}
        </View>
      </Sheet>
    </>
  );
}
