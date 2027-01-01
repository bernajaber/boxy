import {
  DEFAULT_BOARD_BOTS,
  DEFAULT_BOARD_STAGES,
  isRecommendedBoardModel,
  RECOMMENDED_BOARD_EFFORT,
  RECOMMENDED_BOARD_MODEL_LABEL,
} from '@n8n-werk/protocol/host-api/board';
import type {Workspace} from '@n8n-werk/protocol/host-api/types';
import {
  ArrowRightIcon,
  CheckCircle2Icon,
  Columns3Icon,
  Settings2Icon,
  SparklesIcon,
} from 'lucide-react';
import {useMemo, useState} from 'react';

import {Button} from '@/components/ui/button';
import {BotFace} from '@/features/bots/bot-face';
import {useBots} from '@/features/bots/use-bots';
import {PixelDither} from '@/features/home/home';
import {useSettings} from '@/features/settings/use-settings';
import {cn} from '@/lib/utils';

const STAGE_DESCRIPTIONS: Record<string, string> = {
  prepare:
    'Reproduces bugs across tests, scripts, and the running app, or gathers full context from your codebase and knowledge bases for new features.',
  build:
    'Builds the change end to end with clean, architecturally sound code scoped strictly to what is necessary.',
  proof:
    'Showcases visual before/after proof (videos, screenshots, live preview cards) alongside scannable check results so you can verify the fix directly in the UI.',
  'prepare-pr':
    'Moves here only after your approval. Creates or assigns a ticket, aligns the branch name, opens the PR, and monitors CI plus Devhub and Cubic reviews until green.',
};

export function BoardOnboarding({
  project,
  onEnable,
  onOpenModelSettings,
}: {
  project: Workspace;
  onEnable: () => Promise<void>;
  onOpenModelSettings?: () => void;
}): React.JSX.Element {
  const settings = useSettings();
  const botsView = useBots();
  const [enabling, setEnabling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const botsToCreate = useMemo(() => {
    const existing = botsView?.bots ?? [];

    return DEFAULT_BOARD_BOTS.filter(preset => {
      const presetLower = preset.name.toLowerCase();
      const hasMatch = existing.some(bot =>
        (bot.triggers ?? []).some(t => {
          if (!t.enabled || t.when.source !== 'loop') return false;

          const matchedWorkspaces =
            t.when.match?.workspace ?? t.when.match?.project;

          if (
            (t.when.event === 'board.stage.finished' ||
              t.when.event === 'board.stage.entered') &&
            (!matchedWorkspaces?.length ||
              matchedWorkspaces.includes(project.id)) &&
            (!t.when.match?.stage?.length ||
              t.when.match.stage.includes(preset.stageId))
          ) {
            return true;
          }

          return (
            t.when.event === 'board.stage.finished' &&
            Boolean(t.when.match?.stage?.includes(preset.stageId)) &&
            (bot.name.toLowerCase() === presetLower ||
              bot.name.toLowerCase().startsWith(`${presetLower} (`) ||
              bot.job === preset.job)
          );
        }),
      );

      return !hasMatch;
    }).length;
  }, [botsView?.bots, project.id]);

  const {recommendedModel, defaultModelName} = useMemo(() => {
    const models = settings?.models ?? [];
    const defaultModel =
      models.find(m => m.id === settings?.defaultModelId) ?? models[0];

    const recommended =
      defaultModel && isRecommendedBoardModel(defaultModel)
        ? defaultModel
        : models.find(isRecommendedBoardModel);

    return {
      recommendedModel: recommended ?? null,
      defaultModelName: defaultModel?.name ?? 'your thread defaults',
    };
  }, [settings]);

  async function handleEnable() {
    if (enabling) return;
    setEnabling(true);
    setError(null);

    try {
      await onEnable();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setEnabling(false);
    }
  }

  let setupSummary: string;

  const stageCount = DEFAULT_BOARD_STAGES.length;

  if (botsToCreate === 0) {
    setupSummary = `Sets up the ${stageCount} stages and connects your existing board bots to ${project.name}.`;
  } else if (botsToCreate === DEFAULT_BOARD_BOTS.length) {
    setupSummary = `Creates the ${stageCount} stages and ${DEFAULT_BOARD_BOTS.length} bots for ${project.name}.`;
  } else {
    setupSummary = `Sets up the ${stageCount} stages for ${project.name} (reuses existing board bots, creates ${botsToCreate} missing).`;
  }

  return (
    <div className="relative isolate flex h-full min-h-0 flex-1 flex-col overflow-y-auto text-ink">
      <PixelDither />
      <div className="mx-auto flex w-full max-w-[960px] flex-1 flex-col justify-center gap-6 px-6 py-10">
        {/* Header */}
        <div className="flex flex-col gap-2">
          <div className="inline-flex w-fit items-center gap-1.5 rounded-full border border-hairline-soft bg-surface-card px-2.5 py-1 text-[11.5px] font-medium text-muted-ink">
            <Columns3Icon size={13} />
            <span>{project.name} Board</span>
          </div>
          <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-ink">
            Ship bug fixes and features with built-in proof
          </h1>
          <p className="max-w-[620px] text-[13.5px] leading-relaxed text-muted-ink">
            Each task gets its own worktree and moves through four fixed stages.
            Precreated bots challenge and harden every stage before it reaches
            your final review. You can edit any stage&apos;s instructions or add
            more bots anytime.
          </p>
        </div>

        {/* Preset stages + bots */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4">
          {DEFAULT_BOARD_STAGES.map((stage, idx) => {
            const stageBots = DEFAULT_BOARD_BOTS.filter(
              b => b.stageId === stage.id,
            );

            return (
              <div
                key={stage.id}
                className="flex flex-col gap-3 rounded-[14px] border border-hairline-soft bg-surface/70 p-4"
              >
                <div className="flex items-center gap-2">
                  <span className="flex size-5 items-center justify-center rounded-full bg-surface-card text-[11px] font-medium text-muted-ink tabular-nums">
                    {idx + 1}
                  </span>
                  <span className="text-[13.5px] font-medium text-ink">
                    {stage.name}
                  </span>
                  {stage.gate === 'you' && (
                    <span className="ml-auto rounded bg-warning-ink/12 px-1.5 py-0.5 text-[10px] font-medium text-warning-ink">
                      Human gate
                    </span>
                  )}
                </div>

                <p className="flex-1 text-[12.5px] leading-relaxed text-muted-ink">
                  {STAGE_DESCRIPTIONS[stage.id] ?? stage.prompt}
                </p>

                {stageBots.length > 0 && (
                  <div className="flex flex-col gap-1.5 border-t border-hairline-soft pt-2.5">
                    {stageBots.map(bot => (
                      <div
                        key={bot.name}
                        className="flex items-start gap-2 rounded-[9px] bg-surface-card/80 px-2.5 py-2"
                      >
                        <span className="mt-0.5 shrink-0">
                          <BotFace
                            face={bot.face}
                            shape={bot.shape}
                            size={18}
                            seed={bot.name}
                          />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[12px] font-medium text-ink">
                            {bot.name}
                          </div>
                          <div className="text-[11px] leading-snug text-muted-soft">
                            {bot.summary}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Model recommendation */}
        <div
          className={cn(
            'flex items-start gap-3 rounded-[12px] border px-4 py-3 text-[12.5px]',
            recommendedModel
              ? 'border-success-ink/25 bg-success-ink/6'
              : 'border-hairline-soft bg-surface-card/70',
          )}
        >
          {recommendedModel ? (
            <CheckCircle2Icon
              size={15}
              className="mt-0.5 shrink-0 text-success-ink"
            />
          ) : (
            <SparklesIcon
              size={15}
              className="mt-0.5 shrink-0 text-muted-ink"
            />
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-medium text-ink">
              Recommended: {RECOMMENDED_BOARD_MODEL_LABEL} at{' '}
              {RECOMMENDED_BOARD_EFFORT} effort
            </span>
            <span className="text-muted-ink">
              {recommendedModel
                ? `${recommendedModel.name} is enabled. Your board and precreated bots will use it at ${RECOMMENDED_BOARD_EFFORT} effort.`
                : `${RECOMMENDED_BOARD_MODEL_LABEL} is not enabled yet, so your board and bots will use your thread defaults (${defaultModelName}).`}
            </span>
          </div>
          {!recommendedModel && onOpenModelSettings && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onOpenModelSettings}
              className="h-7 shrink-0 gap-1.5 self-center text-[11.5px]"
            >
              <Settings2Icon size={12} />
              <span>Enable in Settings</span>
            </Button>
          )}
        </div>

        {error && (
          <div className="rounded-[10px] border border-danger/25 bg-danger/10 px-3.5 py-2 text-[12px] text-danger">
            {error}
          </div>
        )}

        {/* Action */}
        <div className="flex items-center gap-3">
          <Button
            type="button"
            disabled={enabling}
            onClick={() => void handleEnable()}
            className="gap-1.5"
          >
            <span>{enabling ? 'Setting up board…' : 'Enable board'}</span>
            {!enabling && <ArrowRightIcon size={14} />}
          </Button>
          <span className="text-[12px] text-muted-soft">{setupSummary}</span>
        </div>
      </div>
    </div>
  );
}
