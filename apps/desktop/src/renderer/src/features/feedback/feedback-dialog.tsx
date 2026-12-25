import {
  type FeedbackCategory,
  type FeedbackDiagnosticReport,
  type FeedbackReceipt,
  MAX_FEEDBACK_CHARS,
} from '@n8n-werk/protocol/host-api/feedback';
import {
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  LifeBuoyIcon,
  SendIcon,
} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Textarea} from '@/components/ui/textarea';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {isShortcut, shortcutHint} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {CategoryTabs} from './category-tabs';
import {
  closeFeedback,
  type FeedbackTopic,
  useFeedbackDialog,
} from './feedback-store';
import {interviewFlow} from './interview';
import {InterviewForm} from './interview-form';

const PLACEHOLDERS: Record<FeedbackCategory, string> = {
  bug: 'What were you trying to do? What happened instead?',
  idea: 'What would you like to see? How would it help your workflow?',
  other: 'Share anything else on your mind…',
};

/** Global dialog for sending feedback via the n8n feedback webhook, or signing up for a user interview. */
export function FeedbackDialog({
  onReportProblem,
}: {
  /** Optional shortcut to the thread-scoped diagnostic export when a local thread is open. */
  onReportProblem?: () => void;
}) {
  const {open, category, nonce} = useFeedbackDialog();

  return (
    <Dialog open={open} onOpenChange={next => !next && closeFeedback()}>
      {open && (
        <FeedbackForm
          key={nonce}
          initialCategory={category}
          onReportProblem={onReportProblem}
        />
      )}
    </Dialog>
  );
}

function FeedbackForm({
  initialCategory,
  onReportProblem,
}: {
  initialCategory: FeedbackTopic;
  onReportProblem?: () => void;
}) {
  const [category, setCategory] = useState<FeedbackTopic>(initialCategory);
  const [text, setText] = useState('');
  const [includeReport, setIncludeReport] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reportPreview, setReportPreview] =
    useState<FeedbackDiagnosticReport | null>(null);

  const [reportError, setReportError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<FeedbackReceipt | null>(null);
  // Keep one submissionId across retries of the same draft so the webhook can deduplicate.
  const submissionIdRef = useRef<string | null>(null);

  const trimmed = text.trim();

  useEffect(() => {
    if (!reviewOpen || reportPreview || reportError) return;
    let active = true;

    void host.previewFeedbackReport().then(
      report => {
        if (active) {
          setReportPreview(report);
          submissionIdRef.current = null;
        }
      },
      err => {
        if (active) setReportError(ipcErrorMessage(err));
      },
    );

    return () => {
      active = false;
    };
  }, [reviewOpen, reportPreview, reportError]);

  const updateCategory = (next: FeedbackTopic) => {
    if (next === category) return;
    if (next === 'interview') interviewFlow.formOpened('feedback');
    else interviewFlow.formClosed();
    setCategory(next);
    setError(null);
    submissionIdRef.current = null;
  };

  const updateText = (next: string) => {
    setText(next);
    if (error) setError(null);
    submissionIdRef.current = null;
  };

  const updateIncludeReport = (next: boolean) => {
    setIncludeReport(next);
    submissionIdRef.current = null;
  };

  const submit = async () => {
    if (category === 'interview' || !trimmed || submitting) return;
    setSubmitting(true);
    setError(null);

    try {
      let reportId = reportPreview?.reportId;

      // Pin one diagnostic snapshot before sending so retries without edits send the exact same report and payloadHash.
      if (includeReport && !reportId) {
        const snapshot = await host.previewFeedbackReport();
        setReportPreview(snapshot);
        setReportError(null);
        reportId = snapshot.reportId;
        submissionIdRef.current = null;
      }

      if (!submissionIdRef.current) {
        submissionIdRef.current = crypto.randomUUID();
      }

      const result = await host.submitFeedback({
        category,
        feedback: trimmed,
        submissionId: submissionIdRef.current,
        includeReport,
        ...(includeReport && reportId ? {reportId} : {}),
      });

      if (result.status === 'submitted' || result.status === 'partial') {
        setReceipt(result);

        return;
      }

      if (result.status === 'rejected') {
        if (result.reason === 'report_expired') {
          setReportPreview(null);
          setReportError(null);
          submissionIdRef.current = null;
        }

        setError(
          result.message ??
            'The feedback service rejected this submission. Please try again.',
        );

        return;
      }

      setError(
        result.message ??
          "Couldn't reach the feedback service. Check your connection and try again.",
      );
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (category === 'interview')
    return (
      <DialogContent className="sm:max-w-lg">
        <InterviewForm onSelectTopic={updateCategory} />
      </DialogContent>
    );

  if (receipt) {
    return (
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CheckCircle2Icon className="size-4 text-[#2f7346] dark:text-[#3c8f55]" />
            {category === 'bug'
              ? 'Bug report sent'
              : category === 'idea'
                ? 'Idea sent'
                : 'Feedback sent'}
          </DialogTitle>
          <DialogDescription>
            {receipt.message ??
              'Thanks for the feedback — it has been logged for the team.'}
          </DialogDescription>
        </DialogHeader>

        <DialogFooter>
          <Button size="sm" onClick={() => closeFeedback()}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    );
  }

  return (
    <DialogContent className="sm:max-w-lg">
      <form
        className="contents"
        onSubmit={e => {
          e.preventDefault();
          void submit();
        }}
      >
        <DialogHeader>
          <DialogTitle>Send feedback</DialogTitle>
        </DialogHeader>

        <CategoryTabs
          selected={category}
          disabled={submitting}
          onSelect={updateCategory}
        />

        <Textarea
          id="feedback-message"
          aria-label="Feedback message"
          rows={5}
          autoFocus
          maxLength={MAX_FEEDBACK_CHARS}
          placeholder={PLACEHOLDERS[category]}
          value={text}
          onChange={e => updateText(e.target.value)}
          onKeyDown={e => {
            if (isShortcut('submit-field', e)) {
              e.preventDefault();
              void submit();
            }
          }}
        />

        <div className="grid gap-2">
          <div className="flex items-start justify-between gap-3">
            <label className="flex cursor-pointer items-start gap-2.5 select-none">
              <input
                type="checkbox"
                checked={includeReport}
                onChange={e => updateIncludeReport(e.target.checked)}
                className="peer sr-only"
              />
              <span
                aria-hidden="true"
                className={cn(
                  'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-ring/50',
                  includeReport
                    ? 'border-cta bg-cta text-on-cta'
                    : 'border-hairline bg-surface text-transparent',
                )}
              >
                <CheckIcon size={11} strokeWidth={3} />
              </span>
              <span className="grid gap-0.5">
                <span className="type-small font-medium text-ink">
                  Include diagnostic report
                </span>
                <span className="type-caption text-muted-ink">
                  Keys and tokens are removed before sending. Check the report
                  for other private details.
                </span>
              </span>
            </label>

            <button
              type="button"
              aria-expanded={reviewOpen}
              onClick={() => {
                setReviewOpen(open => {
                  const next = !open;
                  if (next) setReportError(null);

                  return next;
                });
              }}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 type-small text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
            >
              <span>Review</span>
              <ChevronDownIcon
                size={14}
                className={cn(
                  'transition-transform duration-(--duration-fast)',
                  reviewOpen && 'rotate-180',
                )}
              />
            </button>
          </div>

          {reviewOpen && (
            <div className="grid gap-2 rounded-lg border border-hairline-soft bg-surface-card p-3 type-caption">
              {!reportPreview && !reportError && (
                <div className="flex items-center gap-2 text-muted-ink">
                  <SpinnerIcon size={12} />
                  Loading diagnostic report…
                </div>
              )}

              {reportError && (
                <div className="text-destructive">{reportError}</div>
              )}

              {reportPreview && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-muted-ink">
                    <span className="font-medium text-ink">
                      Diagnostic report
                    </span>
                    <span className="flex items-center gap-2">
                      {reportPreview.activeThreadTrace && (
                        <span>
                          {reportPreview.activeThreadTrace.recentEvents.length}{' '}
                          trace events
                        </span>
                      )}
                      {reportPreview.startupLogTail && <span>startup.log</span>}
                      {reportPreview.redactedSecretsCount > 0 && (
                        <span>
                          {reportPreview.redactedSecretsCount} redacted
                        </span>
                      )}
                      <span className="font-medium text-ink">
                        {includeReport ? 'Included' : 'Excluded'}
                      </span>
                    </span>
                  </div>
                  <pre className="max-h-44 overflow-auto rounded-md border border-hairline-soft bg-floor p-2.5 font-mono text-[11px] leading-4 text-body">
                    {JSON.stringify(
                      (({reportId: _omit, ...body}) => body)(reportPreview),
                      null,
                      2,
                    )}
                  </pre>
                </>
              )}

              {onReportProblem && (
                <div className="flex items-center justify-between gap-2 border-t border-hairline-soft pt-2 text-muted-ink">
                  <span>Need to export full thread logs locally?</span>
                  <button
                    type="button"
                    onClick={() => {
                      closeFeedback();
                      onReportProblem();
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 font-medium text-ink hover:underline"
                  >
                    <LifeBuoyIcon size={12} />
                    Export problem report…
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-hairline-soft bg-warning-soft px-3 py-2 type-caption text-muted-ink">
          {includeReport
            ? 'Sends your feedback and the diagnostic report as written to n8n. Check them for private details.'
            : 'Sends your feedback along with app version and platform to n8n. Check it for private details.'}
        </div>

        {error && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <DialogFooter
          keys={[
            [shortcutHint('submit-field', '↵') ?? '↵', 'Send'],
            ['esc', 'Cancel'],
          ]}
        >
          <Button
            type="submit"
            size="sm"
            disabled={!trimmed || submitting}
            className="rounded-full bg-cta px-4 text-on-cta hover:bg-cta/90 hover:text-on-cta"
          >
            {submitting ? <SpinnerIcon size={13} /> : <SendIcon size={13} />}
            Send feedback
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
