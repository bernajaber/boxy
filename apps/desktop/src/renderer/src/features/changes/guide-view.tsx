import type {ReviewGuideStep} from '@n8n-werk/protocol/host-api/review';
import {CheckIcon, LoaderIcon, RefreshCwIcon, SparklesIcon} from 'lucide-react';
import type {ReactNode} from 'react';

import {Button} from '@/components/ui/button';
import {Tabs, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {
  SidebarLabel,
  SidebarMeta,
  SidebarRow,
  SidebarRowMain,
  SidebarSection,
} from '@/features/sidebar/sidebar-parts';
import {cn} from '@/lib/utils';

import {AskCard, StepAsk} from './ask-card';
import {DiffStat} from './diff-stat';
import type {FileChange} from './file-changes';
import {guideSteps} from './guide-steps';
import {type LoadedDiff, lineStats} from './use-file-diffs';
import type {ReviewApi} from './use-review';

export type ReviewMode = 'files' | 'guide';

const stepAnchor = (id: string) => `guide-${id}`;

/** The toolbar's left end: which view of the same changes. */
const MODE_TAB =
  'h-full cursor-pointer rounded-[calc(var(--radius-control)-2px)] border-0 px-2.5 py-0 text-[12px] text-muted-ink hover:bg-floor-hover hover:text-ink data-active:bg-selected data-active:text-ink data-active:shadow-(--shadow-card-edge) dark:text-muted-ink dark:hover:text-ink dark:data-active:border-transparent dark:data-active:bg-selected dark:data-active:text-ink';

export function ModeTabs({
  mode,
  onMode,
}: {
  mode: ReviewMode;
  onMode: (m: ReviewMode) => void;
}) {
  return (
    <Tabs value={mode} onValueChange={v => onMode(v as ReviewMode)}>
      {/* Same height, corner radius, and recessed track as the toolbar's other segmented controls. */}
      <TabsList className="rounded-(--radius-control) border border-hairline bg-floor p-0.5 text-[12px] group-data-horizontal/tabs:h-[30px]">
        <TabsTrigger value="files" className={MODE_TAB}>
          Files
        </TabsTrigger>
        <TabsTrigger value="guide" className={MODE_TAB}>
          Guide
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

/**
 * The Guide view: the changed files in steps, core change first, each with why it changed and a place to ask about
 * it. `renderFile` draws a file's card, the same one the Files view shows.
 */
export function GuideBody({
  review,
  paths,
  renderFile,
}: {
  review: ReviewApi;
  /** The files changed now; a guide's steps only show these. */
  paths: string[];
  renderFile: (path: string) => ReactNode;
}) {
  const {guide, generating, guideError, guideStale} = review;

  if (!guide) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-(--radius-card) border border-dashed border-hairline py-16 text-center text-muted-ink">
        {generating ? (
          <>
            <LoaderIcon size={20} className="animate-spin" />
            <span className="text-[14px] font-medium text-ink">
              Putting the changes in reading order…
            </span>
            <span className="max-w-[48ch] text-[12px]">
              The thread’s model reads the diff and the conversation, then
              groups the files into steps. This can take a minute.
            </span>
          </>
        ) : (
          <>
            <SparklesIcon size={20} strokeWidth={1.5} />
            <span className="text-[14px] font-medium text-ink">
              Review in steps
            </span>
            <span className="max-w-[48ch] text-[12px]">
              Groups the changed files into steps, the core change first, and
              says why each changed.
            </span>
            {guideError && (
              <span className="max-w-[60ch] text-[12px] text-error-ink">
                {guideError}
              </span>
            )}
            <Button
              size="sm"
              disabled={paths.length === 0 || !review.diffsLoaded}
              onClick={review.generateGuide}
            >
              {guideError ? 'Try again' : 'Make a guide'}
            </Button>
          </>
        )}
      </div>
    );
  }

  const steps = guideSteps(guide.steps, paths);

  const core = steps.filter(s => !s.supporting);
  const supporting = steps.filter(s => s.supporting);

  const step = (s: ReviewGuideStep, n?: number) => (
    <Step key={s.id} step={s} n={n} review={review}>
      {s.files.map(f => (
        <div key={f.path} className="flex flex-col gap-1.5">
          {f.note && <p className="px-1 text-[13px] text-body">{f.note}</p>}
          {renderFile(f.path)}
        </div>
      ))}
    </Step>
  );

  return (
    <div className="flex flex-col gap-10 pb-12">
      {(guideStale || guideError) && (
        <div className="flex items-center gap-3 rounded-(--radius-control) border border-hairline bg-surface-card px-3 py-2 text-[13px]">
          <span
            className={cn(
              'min-w-0 flex-1',
              guideError ? 'text-error-ink' : 'text-muted-ink',
            )}
          >
            {guideError ?? 'The files changed since this guide was made.'}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={generating || !review.diffsLoaded}
            onClick={review.generateGuide}
          >
            {generating ? (
              <LoaderIcon size={14} className="animate-spin" />
            ) : (
              <RefreshCwIcon size={14} />
            )}
            Update guide
          </Button>
        </div>
      )}
      {core.map((s, i) => step(s, i + 1))}
      {supporting.length > 0 && (
        <div className="flex flex-col gap-10 border-t border-hairline pt-8">
          <h2 className="-mb-6 type-caption font-medium text-muted-soft">
            Supporting changes
          </h2>
          {supporting.map(s => step(s))}
        </div>
      )}
    </div>
  );
}

function Step({
  step,
  n,
  review,
  children,
}: {
  step: ReviewGuideStep;
  n?: number;
  review: ReviewApi;
  children: ReactNode;
}) {
  const paths = step.files.map(f => f.path);
  const done = paths.every(p => review.viewed.has(p));
  const indent = n !== undefined && 'pl-7';
  const asks = review.asks.filter(a => a.stepId === step.id && !a.path);

  return (
    <section
      id={stepAnchor(step.id)}
      className="flex scroll-mt-[var(--changes-toolbar-h,4rem)] flex-col gap-4"
    >
      <header className="flex flex-col gap-1.5">
        <div className="flex items-baseline gap-3">
          {n !== undefined && (
            <span className="w-4 shrink-0 text-[13px] text-muted-soft tabular-nums">
              {n}
            </span>
          )}
          <h2 className="min-w-0 flex-1 text-[16px] font-semibold">
            {step.title}
          </h2>
          <Button
            variant="ghost"
            size="sm"
            className={cn(
              'shrink-0',
              done ? 'text-success-ink' : 'text-muted-ink',
            )}
            disabled={done}
            onClick={() =>
              review.setViewed(new Set([...review.viewed, ...paths]))
            }
          >
            {done && <CheckIcon size={14} />}
            {done
              ? 'Viewed'
              : `Mark ${paths.length === 1 ? 'file' : `${paths.length} files`} viewed`}
          </Button>
        </div>
        {step.why && (
          <p className={cn('max-w-[72ch] leading-relaxed text-body', indent)}>
            {step.why}
          </p>
        )}
        {step.id !== 'new-since' && (
          <div className={cn('pt-1', indent)}>
            <StepAsk
              draftKey={`${review.threadId ?? ''}:${step.id}`}
              onAsk={question => review.ask({question, stepId: step.id})}
            >
              {asks.map(a => (
                <AskCard
                  key={a.id}
                  ask={a}
                  answering={review.asking.has(a.id)}
                  onDismiss={() => review.dismissAsk(a.id)}
                  onReply={text => review.reply(a.id, text)}
                />
              ))}
            </StepAsk>
          </div>
        )}
      </header>
      {/* The step's text sits under its title, past the number; the file cards span the page like the toolbar above,
          so both edges line up with it. */}
      <div className="flex flex-col gap-4">{children}</div>
    </section>
  );
}

/** The sidebar in Guide mode: each step and its changed files. */
export function GuideNav({
  review,
  changes,
  diffs,
  onSelect,
}: {
  review: ReviewApi;
  changes: FileChange[];
  diffs: Map<string, LoadedDiff>;
  onSelect: (path: string) => void;
}) {
  const {guide, viewed} = review;
  if (!guide) return null;
  const byPath = new Map(changes.map(c => [c.path, c]));
  const steps = guideSteps(
    guide.steps,
    changes.map(c => c.path),
  );

  const row = (s: ReviewGuideStep, label: ReactNode) => {
    const seen = s.files.filter(f => viewed.has(f.path)).length;
    const done = seen === s.files.length;

    return (
      <div key={s.id} className="flex flex-col gap-px pb-2">
        <SidebarRow className="h-auto min-h-[30px]">
          <SidebarRowMain
            className="items-start py-1.5"
            title={s.title}
            onClick={() =>
              document
                .getElementById(stepAnchor(s.id))
                ?.scrollIntoView({block: 'start'})
            }
          >
            {label}
            <SidebarLabel
              className={cn(
                'line-clamp-2 whitespace-normal',
                done && 'text-muted-ink',
              )}
            >
              {s.title}
            </SidebarLabel>
            {done ? (
              <CheckIcon
                size={13}
                className="mt-0.5 shrink-0 text-success-ink"
              />
            ) : (
              <SidebarMeta className="mt-0.5">
                {seen}/{s.files.length}
              </SidebarMeta>
            )}
          </SidebarRowMain>
        </SidebarRow>
        {s.files.map(({path}) => {
          const change = byPath.get(path);
          if (!change) return null;

          return (
            <SidebarRow key={path}>
              <SidebarRowMain
                className="pl-7"
                title={path}
                onClick={() => onSelect(path)}
              >
                <SidebarLabel
                  className={cn(viewed.has(path) && 'text-muted-ink')}
                >
                  {path.split(/[\\/]/).pop()}
                </SidebarLabel>
                <span className="shrink-0 whitespace-nowrap">
                  <DiffStat
                    {...lineStats(change, diffs.get(path))}
                    squares={false}
                  />
                </span>
              </SidebarRowMain>
            </SidebarRow>
          );
        })}
      </div>
    );
  };

  const core = steps.filter(s => !s.supporting);
  const supporting = steps.filter(s => s.supporting);

  return (
    <>
      <SidebarSection>Guide</SidebarSection>
      <nav className="flex flex-col gap-px">
        {core.map((s, i) =>
          row(
            s,
            <span className="w-3 shrink-0 text-center type-caption text-muted-soft tabular-nums">
              {i + 1}
            </span>,
          ),
        )}
      </nav>
      {supporting.length > 0 && (
        <>
          <SidebarSection className="mt-5">Supporting changes</SidebarSection>
          <nav className="flex flex-col gap-px">
            {supporting.map(s => row(s, <span className="w-3 shrink-0" />))}
          </nav>
        </>
      )}
    </>
  );
}
