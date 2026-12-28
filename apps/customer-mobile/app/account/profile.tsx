import { useMemo, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import { Screen } from '@/components/screen';
import { TopBar } from '@/components/top-bar';
import { AuthGate } from '@/components/auth-gate';
import { ErrorState, LoadingState, OfflineBanner } from '@/components/states';
import { useOnline } from '@/hooks/use-online';
import { useAuthStore } from '@/application/auth-store';
import { renewSession } from '@/services/api-client';
import { messageForError } from '@/services/errors';
import { deviceLocale } from '@/services/locale';
import { authRepository } from '@/data/auth-repository';
import { useResolvedLocation } from '@/features/location/api';
import {
  PHONE_COUNTRIES,
  phoneCountryGuess,
  readTypedNumber,
  toE164,
} from '@/features/auth/phone-number';
import {
  PROFILE_REFRESH_KEYS,
  RESIDENCE_OPTIONS,
  confirmEmailCode,
  attachPhone,
  canSendPhoneCode,
  fetchMyProfile,
  isCompleteCode,
  isSmsBlocked,
  isValidFullName,
  requestAttachPhoneCode,
  requestEmailCode,
  residenceChanged,
  saveFullName,
  saveResidence,
} from '@/features/account/profile';
import { useT } from '@/i18n';
import { countryName } from '@/features/account/country-name';
import { Button, Card, Chip, Field, Text, haptics } from '@/ui';

/**
 * Edit profile, matching the website's Profile page: name, mobile number (a code is texted and
 * only a confirmed code stores the number), the optional country you live in, and - for an
 * account that signed up by phone - an email address confirmed with a code. The email address
 * itself is shown, not editable, as on the website.
 */
export default function EditProfileScreen() {
  const t = useT();
  const online = useOnline();
  return (
    <Screen padded={false} edges={['top']}>
      <TopBar title={t('mobileAccount.profile.editTitle')} />
      {!online ? <OfflineBanner /> : null}
      <AuthGate
        title={t('mobileAccount.profile.gateTitle')}
        message={t('mobileAccount.profile.gateMessage')}
      >
        <ProfileForm />
      </AuthGate>
    </Screen>
  );
}

function Panel({
  title,
  lead,
  children,
}: {
  title?: string;
  lead?: string;
  children: React.ReactNode;
}) {
  return (
    <Card className="gap-3">
      {title ? (
        <Text variant="d3" accessibilityRole="header">
          {title}
        </Text>
      ) : null}
      {lead ? (
        <Text variant="ui" tone="secondary">
          {lead}
        </Text>
      ) : null}
      {children}
    </Card>
  );
}

function ProfileForm() {
  const t = useT();
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: fetchMyProfile });
  const refreshed = () => {
    for (const queryKey of PROFILE_REFRESH_KEYS) void qc.invalidateQueries({ queryKey });
  };

  if (me.isPending) return <LoadingState label={t('mobileAccount.profile.loading')} />;
  if (me.isError || !me.data) {
    return (
      <ErrorState
        message={t('mobileAccount.profile.loadError')}
        onRetry={() => void me.refetch()}
      />
    );
  }
  const profile = me.data;

  return (
    <ScrollView
      contentContainerClassName="gap-4 px-4 pb-12"
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    >
      <View className="pb-1 pt-1">
        <Text variant="d1" accessibilityRole="header">
          {t('storefront.profile.heading')}
        </Text>
        <Text variant="ui" tone="secondary" className="mt-2">
          {t('storefront.profile.lead')}
        </Text>
      </View>
      <NamePanel name={profile.fullName} email={profile.email} onSaved={refreshed} />
      <PhonePanel phone={profile.phone} verified={!!profile.phoneVerified} onSaved={refreshed} />
      <ResidencePanel stored={profile.countryOfResidence} onSaved={refreshed} />
      {!profile.email ? <EmailPanel onSaved={refreshed} /> : null}
    </ScrollView>
  );
}

function Notice({ text, tone }: { text: string; tone: 'ok' | 'error' }) {
  return (
    <Text
      variant="footnote"
      tone={tone === 'error' ? 'danger' : 'secondary'}
      accessibilityRole={tone === 'error' ? 'alert' : undefined}
    >
      {text}
    </Text>
  );
}

function NamePanel({
  name,
  email,
  onSaved,
}: {
  name: string;
  email: string | null;
  onSaved: () => void;
}) {
  const t = useT();
  const [fullName, setFullName] = useState(name);
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);
  const save = useMutation({
    mutationFn: () => saveFullName(fullName),
    onSuccess: (updated) => {
      haptics.success();
      setNotice({ text: t('storefront.profile.updated'), tone: 'ok' });
      // The Account screen reads the name from the session user.
      const { user } = useAuthStore.getState();
      if (user) useAuthStore.setState({ user: { ...user, fullName: updated.fullName } });
      onSaved();
    },
    onError: (e) => setNotice({ text: messageForError(e), tone: 'error' }),
  });
  return (
    <Panel>
      <Field
        label={t('storefront.profile.fullName')}
        value={fullName}
        onChangeText={(v) => {
          setFullName(v);
          setNotice(null);
        }}
        autoComplete="name"
        textContentType="name"
      />
      <Field label={t('storefront.profile.email')} value={email ?? ''} editable={false} />
      {notice ? <Notice {...notice} /> : null}
      <Button
        label={t('storefront.profile.save')}
        loading={save.isPending}
        disabled={save.isPending || !isValidFullName(fullName)}
        onPress={() => save.mutate()}
      />
    </Panel>
  );
}

function PhonePanel({
  phone,
  verified,
  onSaved,
}: {
  phone?: string | null;
  verified: boolean;
  onSaved: () => void;
}) {
  const t = useT();
  const [step, setStep] = useState<'idle' | 'entering' | 'confirming'>('idle');
  const located = useResolvedLocation();
  const reachable = useQuery({
    queryKey: ['capabilities', 'phoneSignInCountries'],
    queryFn: authRepository.phoneSignInCountries,
    staleTime: 10 * 60_000,
  });
  const [chosen, setChosen] = useState<string | null>(null);
  const guess = phoneCountryGuess(located.data?.country, deviceLocale.country);
  const country = chosen ?? guess;
  const ordered = useMemo(
    () =>
      guess
        ? [
            ...PHONE_COUNTRIES.filter((c) => c.code === guess),
            ...PHONE_COUNTRIES.filter((c) => c.code !== guess),
          ]
        : PHONE_COUNTRIES,
    [guess],
  );
  const [national, setNational] = useState('');
  const [code, setCode] = useState('');
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);
  const e164 = toE164(country, national);
  const blocked = isSmsBlocked(reachable.data, country);

  const send = useMutation({
    mutationFn: () => requestAttachPhoneCode(e164),
    onSuccess: () => {
      setStep('confirming');
      setNotice({ text: t('storefront.profile.phoneSent'), tone: 'ok' });
    },
    onError: (e) => {
      const body = e instanceof AxiosError ? (e.response?.data as { code?: unknown }) : null;
      setNotice({
        // The API's sentence is written for the sign-in page; this wording fits a profile.
        text:
          body?.code === 'SMS_UNAVAILABLE'
            ? t('storefront.profile.phoneSmsUnavailable')
            : messageForError(e),
        tone: 'error',
      });
    },
  });
  const confirm = useMutation({
    mutationFn: () => attachPhone(e164, code),
    onSuccess: () => {
      haptics.success();
      setStep('idle');
      setCode('');
      setNotice({ text: t('storefront.profile.phoneSaved'), tone: 'ok' });
      onSaved();
    },
    onError: (e) => setNotice({ text: messageForError(e), tone: 'error' }),
  });

  return (
    <Panel title={t('storefront.profile.phoneHeading')} lead={t('storefront.profile.phoneLead')}>
      {phone ? (
        <Text variant="ui" className="font-semibold">
          {phone}
          {verified ? `  (${t('storefront.profile.phoneVerified')})` : ''}
        </Text>
      ) : (
        <Text variant="ui" tone="secondary">
          {t('storefront.profile.phoneNone')}
        </Text>
      )}

      {step === 'idle' ? (
        <Button
          label={phone ? t('storefront.profile.phoneChange') : t('storefront.profile.phoneAdd')}
          variant="secondary"
          onPress={() => {
            setNotice(null);
            setNational('');
            setStep('entering');
          }}
        />
      ) : null}

      {step === 'entering' ? (
        <View className="gap-4">
          <View className="gap-2">
            <Text variant="ui" className="font-semibold">
              {t('storefront.profile.residenceLabel')}
            </Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flexShrink: 0 }}
              contentContainerClassName="gap-2"
              keyboardShouldPersistTaps="handled"
            >
              {ordered.map((c) => (
                <Chip
                  key={c.code}
                  label={`+${c.callingCode} ${countryName(c.code, c.name)}`}
                  selected={c.code === country}
                  onPress={() => {
                    setChosen(c.code);
                    setNotice(null);
                  }}
                />
              ))}
            </ScrollView>
          </View>
          <Field
            label={t('storefront.profile.phoneLabel')}
            value={national}
            onChangeText={(typed) => {
              const read = readTypedNumber(typed, country);
              if (read.country) setChosen(read.country);
              setNational(read.national);
              setNotice(null);
            }}
            keyboardType="phone-pad"
            autoComplete="tel"
            textContentType="telephoneNumber"
          />
          {blocked ? <Notice tone="ok" text={t('storefront.profile.phoneSmsUnavailable')} /> : null}
          {notice ? <Notice {...notice} /> : null}
          <Button
            label={t('storefront.profile.phoneSend')}
            loading={send.isPending}
            disabled={
              !canSendPhoneCode({ e164, national, smsBlocked: blocked, pending: send.isPending })
            }
            onPress={() => send.mutate()}
          />
          <Button
            label={t('storefront.profile.phoneCancel')}
            variant="secondary"
            onPress={() => setStep('idle')}
          />
        </View>
      ) : null}

      {step === 'confirming' ? (
        <View className="gap-4">
          <Field
            label={t('storefront.profile.phoneCodeLabel')}
            value={code}
            onChangeText={(v) => setCode(v.replace(/\D/g, '').slice(0, 6))}
            keyboardType="number-pad"
            autoComplete="sms-otp"
            textContentType="oneTimeCode"
            maxLength={6}
          />
          {notice ? <Notice {...notice} /> : null}
          <Button
            label={t('storefront.profile.phoneConfirm')}
            loading={confirm.isPending}
            disabled={confirm.isPending || !isCompleteCode(code)}
            onPress={() => confirm.mutate()}
          />
          <Button
            label={t('storefront.profile.phoneCancel')}
            variant="secondary"
            onPress={() => setStep('entering')}
          />
        </View>
      ) : null}

      {step === 'idle' && notice ? <Notice {...notice} /> : null}
    </Panel>
  );
}

function ResidencePanel({ stored, onSaved }: { stored?: string | null; onSaved: () => void }) {
  const t = useT();
  const [residence, setResidence] = useState(stored ?? '');
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);
  const save = useMutation({
    mutationFn: () => saveResidence(residence || null),
    onSuccess: () => {
      haptics.success();
      setNotice({ text: t('storefront.profile.residenceSaved'), tone: 'ok' });
      onSaved();
    },
    onError: (e) => setNotice({ text: messageForError(e), tone: 'error' }),
  });
  return (
    <Panel
      title={t('storefront.profile.residenceHeading')}
      lead={t('storefront.profile.residenceLead')}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ flexShrink: 0 }}
        contentContainerClassName="gap-2"
        keyboardShouldPersistTaps="handled"
      >
        <Chip
          label={t('storefront.profile.residenceNotSaid')}
          selected={residence === ''}
          onPress={() => setResidence('')}
        />
        {RESIDENCE_OPTIONS.map((c) => (
          <Chip
            key={c.code}
            label={countryName(c.code, c.name)}
            selected={residence === c.code}
            onPress={() => setResidence(c.code)}
          />
        ))}
      </ScrollView>
      {notice ? <Notice {...notice} /> : null}
      <Button
        label={t('storefront.profile.residenceSave')}
        variant="secondary"
        loading={save.isPending}
        disabled={save.isPending || !residenceChanged(residence, stored)}
        onPress={() => save.mutate()}
      />
    </Panel>
  );
}

function EmailPanel({ onSaved }: { onSaved: () => void }) {
  const t = useT();
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const run = async (work: () => Promise<void>) => {
    setError(null);
    setLoading(true);
    try {
      await work();
    } catch (e) {
      setError(messageForError(e));
    } finally {
      setLoading(false);
    }
  };

  if (done) {
    return (
      <Panel>
        <Text variant="ui" accessibilityRole="alert">
          {t('storefront.becomeOrganizer.accountEmailDone', { email: done })}
        </Text>
      </Panel>
    );
  }
  return (
    <Panel
      title={t('storefront.becomeOrganizer.accountEmailTitle')}
      lead={t('storefront.becomeOrganizer.accountEmailLead')}
    >
      {!sentTo ? (
        <>
          <Field
            label={t('storefront.becomeOrganizer.emailLabel')}
            value={email}
            onChangeText={setEmail}
            keyboardType="email-address"
            autoCapitalize="none"
            autoComplete="email"
            textContentType="emailAddress"
          />
          {error ? <Notice text={error} tone="error" /> : null}
          <Button
            label={t('storefront.becomeOrganizer.emailSend')}
            loading={loading}
            disabled={loading || !email.includes('@')}
            onPress={() =>
              void run(async () => {
                await requestEmailCode(email.trim());
                setSentTo(email.trim());
              })
            }
          />
        </>
      ) : (
        <>
          <Text variant="ui" tone="secondary">
            {t('storefront.becomeOrganizer.emailCodeSent', { email: sentTo })}
          </Text>
          <Field
            label={t('storefront.becomeOrganizer.emailCodeLabel')}
            value={code}
            onChangeText={(v) => setCode(v.replace(/\D/g, '').slice(0, 6))}
            keyboardType="number-pad"
            maxLength={6}
          />
          {error ? <Notice text={error} tone="error" /> : null}
          <Button
            label={t('storefront.becomeOrganizer.emailConfirm')}
            loading={loading}
            disabled={loading || !isCompleteCode(code)}
            onPress={() =>
              void run(() =>
                confirmEmailCode(sentTo, code, {
                  onDone: (saved) => {
                    setDone(saved);
                    onSaved();
                  },
                  afterSaved: async () => {
                    // The token still names the account as it was; a rotation carries the new address.
                    await renewSession();
                    await useAuthStore.getState().hydrate();
                  },
                }),
              )
            }
          />
          <Button
            label={t('storefront.becomeOrganizer.emailChange')}
            variant="secondary"
            onPress={() => {
              setSentTo(null);
              setCode('');
              setError(null);
            }}
          />
        </>
      )}
    </Panel>
  );
}
