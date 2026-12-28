import {
  CheckIcon,
  EyeOffIcon,
  ListIcon,
  MonitorIcon,
  PlusIcon,
  RepeatIcon,
  RotateCcwIcon,
  TypeIcon,
  XIcon,
} from 'lucide-react';
import {type ReactElement, useId, useState} from 'react';

import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {SettingsSelect} from '@/components/settings-select';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Switch} from '@/components/ui/switch';
import {
  setAccessibility,
  useAccessibility,
  useIncreasedContrast,
  useReducedMotion,
} from '@/lib/accessibility';
import {
  DEFAULT_PHRASES,
  MAX_PHRASE_LENGTH,
  MAX_PHRASES,
  isRotatingWords,
  isWorkingWords,
  resetPhrases,
  setPhrases,
  setWorkingWords,
  useWorkingPhrases,
  useWorkingWords,
} from '@/lib/working-words';

const wordOptions = {
  off: {
    value: 'off',
    label: 'Off',
    description: 'Show only a still icon.',
    icon: <EyeOffIcon size={12} />,
  },
  plain: {
    value: 'plain',
    label: 'Plain',
    description: 'Show “Thinking…” without animation.',
    icon: <TypeIcon size={12} />,
  },
  playful: {
    value: 'playful',
    label: 'Rotating',
    description: 'Change the phrase every four seconds.',
    icon: <RepeatIcon size={12} />,
  },
  custom: {
    value: 'custom',
    label: 'Custom',
    description: 'Rotate through your own phrases every four seconds.',
    icon: <ListIcon size={12} />,
  },
};

function isSameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function PhraseList(): ReactElement {
  const saved = useWorkingPhrases();
  // Keep the snapshot when the user clears the last pill so they can start fresh
  // while storage falls back to defaults; any external update changes `saved` and exits this state.
  const [clearedAt, setClearedAt] = useState<readonly string[] | null>(null);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const descriptionId = useId();

  const cleared = clearedAt !== null && clearedAt === saved;
  const phrases = cleared ? [] : saved;
  const atLimit = phrases.length >= MAX_PHRASES;
  const atDefault = !cleared && isSameList(saved, DEFAULT_PHRASES);
  const showCharCount = draft.length >= MAX_PHRASE_LENGTH - 30;

  const add = () => {
    const clean = draft.trim().slice(0, MAX_PHRASE_LENGTH).trim();
    if (!clean) return;

    if (phrases.includes(clean)) {
      setNotice('Already in your list.');

      return;
    }

    if (phrases.length >= MAX_PHRASES) {
      setNotice(`Limit of ${MAX_PHRASES} phrases reached.`);

      return;
    }

    setClearedAt(null);
    setPhrases([...phrases, clean]);
    setDraft('');
    setNotice(null);
  };

  const remove = (index: number) => {
    const next = phrases.filter((_, i) => i !== index);

    if (next.length === 0) {
      resetPhrases();
      setClearedAt(DEFAULT_PHRASES);
    } else {
      setPhrases(next);
    }

    setNotice(null);
  };

  const reset = () => {
    setClearedAt(null);
    resetPhrases();
    setDraft('');
    setNotice(null);
  };

  return (
    <div className="flex flex-col gap-3 py-4 [&+&]:border-t [&+&]:border-hairline-soft">
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <span className="type-small font-medium text-ink">
              Your phrases
            </span>
            {phrases.length === 0 ? (
              <span className="type-caption text-muted-ink">
                Using defaults
              </span>
            ) : (
              <span
                className={
                  atLimit
                    ? 'rounded-full bg-floor-hover px-1.5 py-0.5 type-caption font-medium text-ink tabular-nums'
                    : 'type-caption text-muted-ink tabular-nums'
                }
              >
                {phrases.length} / {MAX_PHRASES}
              </span>
            )}
          </div>
          <p id={descriptionId} className="type-small text-muted-ink">
            {atLimit
              ? `Limit of ${MAX_PHRASES} phrases reached. Remove one to add another.`
              : 'Add phrases below or remove ones you don’t want.'}
          </p>
        </div>
        {!atDefault && phrases.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 px-2 text-muted-ink hover:text-ink"
            onClick={reset}
          >
            <RotateCcwIcon size={12} />
            Reset to defaults
          </Button>
        )}
      </div>

      {phrases.length === 0 ? (
        <div className="flex items-center justify-between gap-3 rounded-(--radius-control) border border-dashed border-hairline px-3 py-2.5 type-small text-muted-ink">
          <span>No custom phrases — falling back to defaults.</span>
          <Button variant="ghost" size="xs" onClick={reset}>
            Restore defaults
          </Button>
        </div>
      ) : (
        <div className="max-h-48 overflow-y-auto rounded-(--radius-control) border border-hairline-soft bg-surface/40 p-2.5">
          <div className="flex flex-wrap gap-1.5">
            {phrases.map((phrase, idx) => (
              <span
                key={phrase}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-hairline bg-surface py-1 pr-1.5 pl-2.5 type-small text-ink"
              >
                <span className="truncate">{phrase}</span>
                <button
                  type="button"
                  aria-label={`Remove ${phrase}`}
                  onClick={() => remove(idx)}
                  className="flex size-4 shrink-0 items-center justify-center rounded-full text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                >
                  <XIcon size={11} />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      <form
        className="flex items-center gap-2"
        onSubmit={e => {
          e.preventDefault();
          add();
        }}
      >
        <div className="relative flex-1">
          <Input
            aria-label="Add a phrase"
            aria-describedby={descriptionId}
            placeholder={
              atLimit
                ? `Limit reached (${MAX_PHRASES} phrases)`
                : 'Add a phrase and press Enter…'
            }
            disabled={atLimit}
            value={draft}
            maxLength={MAX_PHRASE_LENGTH}
            className={
              showCharCount
                ? 'h-8 w-full bg-surface pr-16 type-small'
                : 'h-8 w-full bg-surface type-small'
            }
            onChange={e => {
              setDraft(e.target.value);
              if (notice) setNotice(null);
            }}
          />
          {showCharCount && !atLimit && (
            <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 type-caption text-muted-ink tabular-nums">
              {draft.length}/{MAX_PHRASE_LENGTH}
            </span>
          )}
        </div>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          disabled={atLimit || !draft.trim()}
          className="h-8 gap-1.5 px-3"
        >
          <PlusIcon size={13} />
          Add
        </Button>
      </form>
      {notice && (
        <output className="-mt-1.5 block type-caption text-muted-ink">
          {notice}
        </output>
      )}
    </div>
  );
}

function DeviceSetting({
  title,
  description,
  always,
  active,
  onChange,
}: {
  title: string;
  description: string;
  always: boolean;
  active: boolean;
  onChange: (enabled: boolean) => void;
}): ReactElement {
  const id = useId();
  const device = active ? 'System (on)' : 'System (off)';

  return (
    <SettingsRow title={title} description={description} descriptionId={id}>
      <SettingsSelect
        aria-label={title}
        aria-describedby={id}
        label={always ? 'Always' : device}
        value={always ? 'always' : 'system'}
        options={[
          {
            value: 'system',
            label: 'System',
            description: 'Follow your device setting.',
            icon: <MonitorIcon size={12} />,
          },
          {
            value: 'always',
            label: 'Always',
            description: 'Keep this on in Boxy.',
            icon: <CheckIcon size={12} />,
          },
        ]}
        onValueChange={value => onChange(value === 'always')}
      />
    </SettingsRow>
  );
}

export function AccessibilityTab({blurb}: {blurb: string}): ReactElement {
  const prefs = useAccessibility();
  const reduced = useReducedMotion();
  const contrast = useIncreasedContrast();
  const words = useWorkingWords();
  const selected = wordOptions[words];
  const wordsId = useId();
  const progressId = useId();
  const readerId = useId();
  const countsId = useId();

  return (
    <>
      <SettingsHeader title="Accessibility" description={blurb} />
      <SettingsSection
        title="Motion and activity"
        hint="What you see while the agent works."
      >
        <SettingsCard>
          <DeviceSetting
            title="Reduce motion"
            description="Stop animations, smooth scrolling and rotating phrases."
            always={prefs.reduceMotion}
            active={reduced}
            onChange={reduceMotion => setAccessibility({reduceMotion})}
          />
          <SettingsRow
            title="Spinner words"
            descriptionId={wordsId}
            description={
              reduced && isRotatingWords(words)
                ? 'Boxy shows “Thinking…” while reduced motion is on.'
                : selected.description
            }
          >
            <SettingsSelect
              aria-label="Spinner words"
              aria-describedby={wordsId}
              label={selected.label}
              value={words}
              options={Object.values(wordOptions)}
              onValueChange={value => {
                if (isWorkingWords(value)) setWorkingWords(value);
              }}
            />
          </SettingsRow>
          {words === 'custom' && <PhraseList />}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Display"
        hint="Make controls and text easier to see."
      >
        <SettingsCard>
          <DeviceSetting
            title="Increase contrast"
            description="Make text, borders and keyboard focus more distinct."
            always={prefs.increaseContrast}
            active={contrast}
            onChange={increaseContrast => setAccessibility({increaseContrast})}
          />
          <SettingsRow
            title="Show line counts"
            descriptionId={countsId}
            description="Show lines added and removed next to each file and branch in Source control. Hidden in narrow panels."
          >
            <Switch
              aria-label="Show line counts"
              aria-describedby={countsId}
              checked={prefs.showLineCounts}
              onCheckedChange={showLineCounts =>
                setAccessibility({showLineCounts})
              }
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Screen readers"
        hint="Choose what your screen reader can read."
      >
        <SettingsCard>
          <SettingsRow
            title="Announce progress"
            descriptionId={progressId}
            description="Announce when the agent starts, needs your input or finishes."
          >
            <Switch
              aria-label="Announce progress"
              aria-describedby={progressId}
              checked={prefs.announceProgress}
              onCheckedChange={announceProgress =>
                setAccessibility({announceProgress})
              }
            />
          </SettingsRow>
          <SettingsRow
            title="Terminal and code editor support"
            descriptionId={readerId}
            description="Make terminal output available to screen readers and turn on screen reader mode in code editors."
          >
            <Switch
              aria-label="Terminal and code editor support"
              aria-describedby={readerId}
              checked={prefs.screenReader}
              onCheckedChange={screenReader => setAccessibility({screenReader})}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
