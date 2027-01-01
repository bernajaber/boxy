import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Switch} from '@/components/ui/switch';
import {
  FEATURE_FLAGS,
  type FeatureFlagId,
  useFeatureFlags,
} from '@/features/feature-flags';

const IDS = (Object.keys(FEATURE_FLAGS) as FeatureFlagId[]).filter(
  id => id !== 'cloud',
);

/** Features still being built. Defaults follow `HOST_FLAG_DEFAULTS` (with `cloud` off by default). */
export function FeatureFlagsTab({blurb}: {blurb: string}) {
  const flags = useFeatureFlags();

  return (
    <>
      <SettingsHeader title="Feature flags" description={blurb} />
      <SettingsSection
        title="Experimental"
        hint="These features are currently in experimental mode and the experience isn't polished yet."
      >
        <SettingsCard>
          {IDS.length === 0 && (
            <SettingsRow
              title="Nothing behind a flag"
              description="Every feature in this version is on for everyone."
            />
          )}
          {IDS.map(id => (
            <SettingsRow
              key={id}
              title={FEATURE_FLAGS[id].label}
              description={FEATURE_FLAGS[id].description}
            >
              <Switch
                checked={flags.enabled(id)}
                onCheckedChange={on => flags.set(id, on)}
                aria-label={FEATURE_FLAGS[id].label}
              />
            </SettingsRow>
          ))}
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
