import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {MicIcon} from 'lucide-react';

import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {SettingsSelect} from '@/components/settings-select';
import {StatusDot} from '@/components/status-dot';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {Switch} from '@/components/ui/switch';
import {useFeatureFlag} from '@/features/feature-flags';
import {
  hasVoiceProviderCredential,
  resolveVoiceModel,
  resolveVoiceName,
  VOICE_MODELS,
  VOICE_PROVIDERS,
  VOICES_BY_PROVIDER,
  type VoiceProviderId,
} from '@/features/voice/voice-models';
import {local} from '@/lib/host';

import type {Save} from './agent-tab';
import {ProviderAvatar} from './provider-avatar';

const INPUT_MODES = [
  {
    value: 'live',
    label: 'Hands-free (Live)',
    description:
      'Listens continuously while voice control is open. Just speak.',
  },
  {
    value: 'ptt',
    label: 'Hold Space to talk',
    description: 'Only sends audio while you hold the Space bar.',
  },
] as const;

export function VoiceSettingsSection({
  settings,
  onSave,
  onConnectProvider,
}: {
  settings: AppSettings;
  onSave: Save;
  onConnectProvider: (providerId: VoiceProviderId) => void;
}) {
  const voiceControlOn =
    useFeatureFlag('voiceControl') ||
    Boolean(settings.featureFlags.voiceControl);

  if (!voiceControlOn) return null;

  const activeModel = resolveVoiceModel(
    settings.voiceModelId,
    settings.credentials,
    settings.voiceAvailableProviders,
  );

  const providerConnected = hasVoiceProviderCredential(
    activeModel.providerId,
    settings.credentials,
    settings.voiceAvailableProviders,
  );

  const voices = VOICES_BY_PROVIDER[activeModel.providerId];
  const activeVoice = resolveVoiceName(
    activeModel.providerId,
    settings.voiceName,
  );

  const inputMode = settings.voiceInputMode ?? 'live';
  const spokenReplies = settings.voiceSpokenReplies ?? false;
  const isMac =
    typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);

  const isDesktop = Boolean(local());
  const shortcutHintText = isDesktop
    ? `Press ${isMac ? 'Cmd+Shift+Space' : 'Ctrl+Shift+Space'} anywhere to start talking.`
    : `Press ${isMac ? 'Cmd+Shift+M' : 'Ctrl+Shift+M'} to start talking.`;

  const hasChatGptSubscription =
    activeModel.providerId === 'openai' &&
    !providerConnected &&
    settings.credentials.some(c => c.authKind === 'chatgpt-subscription');

  return (
    <SettingsSection
      title="Voice control"
      hint={`Reuses your provider API keys. ${shortcutHintText}`}
    >
      <SettingsCard>
        <SettingsRow title="Voice model" description={activeModel.description}>
          <SettingsSelect
            title="Voice model"
            aria-label="Voice model"
            icon={
              <ProviderAvatar
                providerId={activeModel.providerId}
                name={activeModel.providerName}
                size={16}
                className="border-0 bg-transparent"
              />
            }
            label={activeModel.name}
            value={activeModel.id}
            onValueChange={next => {
              const nextModel = VOICE_MODELS.find(m => m.id === next);
              if (!nextModel) return;
              const nextVoice = resolveVoiceName(
                nextModel.providerId,
                settings.voiceName,
              );

              void onSave({
                voiceModelId: nextModel.id,
                voiceName: nextVoice.value,
              });
            }}
            groups={VOICE_PROVIDERS.map(provider => {
              const isConnected = hasVoiceProviderCredential(
                provider.id,
                settings.credentials,
                settings.voiceAvailableProviders,
              );

              return {
                label: provider.name,
                options: VOICE_MODELS.filter(
                  m => m.providerId === provider.id,
                ).map(m => ({
                  value: m.id,
                  label: m.name,
                  description: m.description,
                  badge: isConnected ? (
                    m.badge ? (
                      <Badge variant="secondary">{m.badge}</Badge>
                    ) : undefined
                  ) : (
                    <Badge variant="outline">Needs key</Badge>
                  ),
                  icon: (
                    <ProviderAvatar
                      providerId={m.providerId}
                      name={m.providerName}
                      size={18}
                      className="border-0 bg-transparent"
                    />
                  ),
                })),
              };
            })}
          />
        </SettingsRow>

        <div className="border-t border-hairline-soft py-3.5">
          {providerConnected ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 type-small text-muted-ink">
                <StatusDot tone="good" />
                <span>
                  Ready — using your{' '}
                  <span className="font-medium text-ink">
                    {activeModel.providerName}
                  </span>{' '}
                  API key from Providers
                </span>
              </div>
              <span className="type-caption text-muted-ink">
                No extra setup needed
              </span>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-2.5 type-small text-muted-ink">
                  <StatusDot tone="warn" />
                  <span>
                    Add your{' '}
                    <span className="font-medium text-ink">
                      {activeModel.providerName}
                    </span>{' '}
                    API key to use {activeModel.name}
                  </span>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => onConnectProvider(activeModel.providerId)}
                >
                  Add {activeModel.providerName} key
                </Button>
              </div>
              {hasChatGptSubscription ? (
                <p className="pl-[18px] type-caption text-muted-ink">
                  ChatGPT subscriptions do not include OpenAI Realtime — add an
                  OpenAI API key to use voice control.
                </p>
              ) : null}
            </div>
          )}
        </div>

        <SettingsRow
          title="Spoken replies"
          description="Speak confirmations and answers aloud. Off by default — voice control acts silently and shows status in the HUD."
        >
          <Switch
            checked={spokenReplies}
            onCheckedChange={checked =>
              void onSave({voiceSpokenReplies: checked})
            }
            aria-label="Spoken replies"
          />
        </SettingsRow>

        {spokenReplies ? (
          <SettingsRow title="Voice" description={activeVoice.description}>
            <SettingsSelect
              title="Voice"
              aria-label="Voice"
              label={activeVoice.label}
              value={activeVoice.value}
              onValueChange={next => void onSave({voiceName: next})}
              options={voices.map(v => ({
                value: v.value,
                label: v.label,
                description: v.description,
              }))}
            />
          </SettingsRow>
        ) : null}

        <SettingsRow
          title="Input mode"
          description="How voice control listens when active. You can also toggle this right from the HUD."
        >
          <SettingsSelect
            title="Input mode"
            aria-label="Input mode"
            icon={<MicIcon size={12} />}
            label={
              INPUT_MODES.find(m => m.value === inputMode)?.label ??
              'Hands-free (Live)'
            }
            value={inputMode}
            onValueChange={next =>
              void onSave({
                voiceInputMode: next === 'ptt' ? 'ptt' : 'live',
              })
            }
            options={INPUT_MODES.map(m => ({...m}))}
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}
