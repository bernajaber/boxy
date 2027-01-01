import {WERK_PRIVACY_URL} from '@n8n-werk/protocol/constants';
import {
  FEEDBACK_ATTACHMENT_MIME_TYPES,
  type FeedbackAttachmentInput,
  type FeedbackAttachmentMimeType,
  type FeedbackCategory,
  type FeedbackDiagnosticReport,
  type FeedbackReceipt,
  MAX_FEEDBACK_ATTACHMENT_BYTES,
  MAX_FEEDBACK_ATTACHMENTS,
  MAX_FEEDBACK_CHARS,
  MAX_FEEDBACK_TOTAL_ATTACHMENT_BYTES,
  MAX_FEEDBACK_ZIP_BYTES,
} from '@n8n-werk/protocol/host-api/feedback';
import {
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  FileArchiveIcon,
  FileTextIcon,
  InfoIcon,
  LifeBuoyIcon,
  PaperclipIcon,
  PlusIcon,
  SendIcon,
  XIcon,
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
import {Input} from '@/components/ui/input';
import {Label} from '@/components/ui/label';
import {Textarea} from '@/components/ui/textarea';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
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

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ALLOWED_MIME_SET = new Set<string>(FEEDBACK_ATTACHMENT_MIME_TYPES);

const ACCEPT_ATTR =
  'image/png,image/jpeg,image/webp,application/pdf,text/plain,application/json,text/csv,application/zip,.png,.jpg,.jpeg,.webp,.pdf,.txt,.log,.md,.json,.csv,.zip';

interface DraftAttachment {
  id: string;
  name: string;
  size: number;
  mimeType: FeedbackAttachmentMimeType;
  data: string;
  previewUrl?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function inferMimeType(file: File): FeedbackAttachmentMimeType | null {
  if (ALLOWED_MIME_SET.has(file.type)) {
    return file.type as FeedbackAttachmentMimeType;
  }

  const lower = file.name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.zip')) return 'application/zip';
  if (lower.endsWith('.txt') || lower.endsWith('.log') || lower.endsWith('.md'))
    return 'text/plain';

  return null;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };

    reader.onerror = () => {
      reject(new Error(`Couldn't read "${file.name}".`));
    };

    reader.readAsDataURL(file);
  });
}

const MAX_ATTACHMENT_NAME_LENGTH = 160;

function fallbackAttachmentName(mimeType: FeedbackAttachmentMimeType): string {
  if (mimeType === 'image/png') return 'screenshot.png';
  if (mimeType === 'image/jpeg') return 'screenshot.jpg';
  if (mimeType === 'image/webp') return 'screenshot.webp';
  if (mimeType === 'application/pdf') return 'attachment.pdf';
  if (mimeType === 'application/zip') return 'attachment.zip';
  if (mimeType === 'application/json') return 'attachment.json';
  if (mimeType === 'text/csv') return 'attachment.csv';

  return 'attachment.txt';
}

function normalizeAttachmentName(
  rawName: string,
  mimeType: FeedbackAttachmentMimeType,
): string {
  const trimmedName = rawName.trim() || fallbackAttachmentName(mimeType);
  if (trimmedName.length <= MAX_ATTACHMENT_NAME_LENGTH) return trimmedName;

  const dot = trimmedName.lastIndexOf('.');
  const ext =
    dot > 0 && trimmedName.length - dot <= 16 ? trimmedName.slice(dot) : '';

  const stemBudget = Math.max(1, MAX_ATTACHMENT_NAME_LENGTH - ext.length);

  return `${trimmedName.slice(0, stemBudget)}${ext}`;
}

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
  const [files, setFiles] = useState<DraftAttachment[]>([]);
  const [pendingFileReads, setPendingFileReads] = useState(0);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [contactEmail, setContactEmail] = useState('');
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
  const fileInputRef = useRef<HTMLInputElement>(null);
  const filesRef = useRef<DraftAttachment[]>([]);
  const fileQueueRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef(true);

  const trimmed = text.trim();
  const trimmedEmail = contactEmail.trim();
  const emailInvalid =
    trimmedEmail.length > 0 &&
    (trimmedEmail.length > 254 || !EMAIL_RE.test(trimmedEmail));

  const canSubmit =
    Boolean(trimmed) && !emailInvalid && !submitting && pendingFileReads === 0;

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  const updateContactEmail = (next: string) => {
    setContactEmail(next);
    if (error) setError(null);
    submissionIdRef.current = null;
  };

  const updateIncludeReport = (next: boolean) => {
    setIncludeReport(next);
    submissionIdRef.current = null;
  };

  const addFiles = (incoming: FileList | File[]) => {
    const list = Array.from(incoming);
    if (list.length === 0) return;

    setPendingFileReads(count => count + 1);

    const run = async () => {
      try {
        if (!mountedRef.current) return;
        setFileError(null);

        const current = filesRef.current;
        let totalBytes = current.reduce((sum, f) => sum + f.size, 0);
        let firstError: string | null = null;
        const added: DraftAttachment[] = [];

        for (const file of list) {
          if (current.length + added.length >= MAX_FEEDBACK_ATTACHMENTS) {
            firstError ??= `You can attach up to ${MAX_FEEDBACK_ATTACHMENTS} files.`;
            break;
          }

          const mimeType = inferMimeType(file);

          if (!mimeType) {
            firstError ??= `${file.name} isn't a supported file type (PNG, JPG, WebP, PDF, TXT, JSON, CSV, or ZIP).`;
            continue;
          }

          if (file.size === 0) {
            firstError ??= `${file.name} is empty.`;
            continue;
          }

          const maxBytes =
            mimeType === 'application/zip'
              ? MAX_FEEDBACK_ZIP_BYTES
              : MAX_FEEDBACK_ATTACHMENT_BYTES;

          if (file.size > maxBytes) {
            const limitMb = Math.round(maxBytes / (1024 * 1024));
            firstError ??= `${file.name} is too large (${formatBytes(file.size)}). Max ${limitMb} MB per file.`;
            continue;
          }

          if (totalBytes + file.size > MAX_FEEDBACK_TOTAL_ATTACHMENT_BYTES) {
            const totalMb = Math.round(
              MAX_FEEDBACK_TOTAL_ATTACHMENT_BYTES / (1024 * 1024),
            );

            firstError ??= `Total attachment size can't exceed ${totalMb} MB.`;
            continue;
          }

          try {
            const data = await readFileAsBase64(file);
            if (!mountedRef.current) return;

            const name = normalizeAttachmentName(file.name, mimeType);
            const previewUrl = mimeType.startsWith('image/')
              ? `data:${mimeType};base64,${data}`
              : undefined;

            added.push({
              id: crypto.randomUUID(),
              name,
              size: file.size,
              mimeType,
              data,
              previewUrl,
            });

            totalBytes += file.size;
          } catch (err) {
            firstError ??=
              err instanceof Error
                ? err.message
                : `Couldn't read ${file.name}.`;
          }
        }

        if (!mountedRef.current) return;

        if (added.length > 0) {
          const next = [...filesRef.current, ...added];
          filesRef.current = next;
          setFiles(next);
          setError(null);
          submissionIdRef.current = null;
        }

        if (firstError) {
          setFileError(firstError);
        }
      } finally {
        if (mountedRef.current) {
          setPendingFileReads(count => Math.max(0, count - 1));
        }
      }
    };

    fileQueueRef.current = fileQueueRef.current.then(run, run);
  };

  const removeFile = (id: string) => {
    const next = filesRef.current.filter(item => item.id !== id);
    filesRef.current = next;
    setFiles(next);
    setFileError(null);
    submissionIdRef.current = null;
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const pastedFiles = Array.from(e.clipboardData.files);
    if (pastedFiles.length === 0) return;
    e.preventDefault();
    void addFiles(pastedFiles);
  };

  const submit = async () => {
    if (category === 'interview' || !canSubmit) return;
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

      const attachments: FeedbackAttachmentInput[] = files.map(file => ({
        name: file.name,
        mimeType: file.mimeType,
        data: file.data,
      }));

      const result = await host.submitFeedback({
        category,
        feedback: trimmed,
        submissionId: submissionIdRef.current,
        includeReport,
        ...(includeReport && reportId ? {reportId} : {}),
        ...(attachments.length > 0 ? {attachments} : {}),
        ...(trimmedEmail ? {contactEmail: trimmedEmail} : {}),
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
            <CheckCircle2Icon className="size-4 text-success-ink" />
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

  const noticeText =
    files.length > 0 && includeReport
      ? 'Sends your feedback, attached files, and the diagnostic report as written to n8n. Check them for private details.'
      : files.length > 0
        ? 'Sends your feedback and attached files as written to n8n. Check them for private details.'
        : includeReport
          ? 'Sends your feedback and the diagnostic report as written to n8n. Check them for private details.'
          : 'Sends your feedback along with app version and platform to n8n. Check it for private details.';

  return (
    <DialogContent className="sm:max-w-lg">
      <form
        className="contents"
        onPaste={handlePaste}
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
          rows={4}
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

        {/* File attachments */}
        <div className="grid gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ACCEPT_ATTR}
            className="hidden"
            aria-label="Attach files"
            onChange={e => {
              if (e.target.files) void addFiles(e.target.files);
              e.target.value = '';
            }}
          />

          {files.length === 0 ? (
            <button
              type="button"
              disabled={submitting}
              onClick={() => fileInputRef.current?.click()}
              onDragOver={e => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={e => {
                e.preventDefault();
                setDragging(false);
                if (e.dataTransfer.files) void addFiles(e.dataTransfer.files);
              }}
              className={cn(
                'flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-dashed px-3 py-2 text-left transition-colors',
                dragging
                  ? 'border-cta bg-cta/5 text-ink'
                  : 'border-hairline bg-surface/40 text-muted-ink hover:border-hairline-strong hover:bg-floor-hover hover:text-ink',
              )}
            >
              <span className="flex items-center gap-2 type-small font-medium text-ink">
                <PaperclipIcon size={14} className="shrink-0 text-muted-ink" />
                Attach files
              </span>
              <span className="type-caption text-muted-ink">
                Drop, paste, or browse · up to {MAX_FEEDBACK_ATTACHMENTS} files
              </span>
            </button>
          ) : (
            <div
              onDragOver={e => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={e => {
                e.preventDefault();
                setDragging(false);
                if (e.dataTransfer.files) void addFiles(e.dataTransfer.files);
              }}
              className={cn(
                'grid gap-2 rounded-lg transition-colors',
                dragging && 'ring-1 ring-cta',
              )}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                {files.map(file => (
                  <div
                    key={file.id}
                    className="flex max-w-full items-center gap-2 rounded-lg border border-hairline-soft bg-surface-card py-1 pr-1.5 pl-1.5"
                  >
                    {file.previewUrl ? (
                      <img
                        src={file.previewUrl}
                        alt={file.name}
                        className="size-7 shrink-0 rounded object-cover"
                      />
                    ) : (
                      <span className="flex size-7 shrink-0 items-center justify-center rounded bg-surface text-muted-ink">
                        {file.mimeType === 'application/zip' ? (
                          <FileArchiveIcon size={14} />
                        ) : (
                          <FileTextIcon size={14} />
                        )}
                      </span>
                    )}
                    <div className="min-w-0">
                      <div className="max-w-[140px] truncate type-caption font-medium text-ink">
                        {file.name}
                      </div>
                      <div className="text-[11px] leading-tight text-muted-ink">
                        {formatBytes(file.size)}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={submitting}
                      aria-label={`Remove ${file.name}`}
                      onClick={() => removeFile(file.id)}
                      className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                    >
                      <XIcon size={12} />
                    </button>
                  </div>
                ))}

                {files.length < MAX_FEEDBACK_ATTACHMENTS && (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex h-[38px] cursor-pointer items-center gap-1 rounded-lg border border-dashed border-hairline px-2.5 type-caption font-medium text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                  >
                    <PlusIcon size={13} />
                    Add
                  </button>
                )}
              </div>
            </div>
          )}

          {fileError && (
            <p
              role="alert"
              className="flex items-center gap-1.5 type-caption text-destructive"
            >
              <CircleAlertIcon size={13} className="shrink-0" />
              <span>{fileError}</span>
            </p>
          )}
        </div>

        {/* Optional follow-up email */}
        <div className="grid gap-1.5">
          <Label htmlFor="feedback-email">
            Email <span className="font-normal text-muted-ink">(optional)</span>
          </Label>
          <Input
            id="feedback-email"
            type="email"
            autoComplete="email"
            maxLength={254}
            disabled={submitting}
            placeholder="you@example.com"
            value={contactEmail}
            onChange={e => updateContactEmail(e.target.value)}
            onKeyDown={e => {
              if (isShortcut('submit-field', e)) {
                e.preventDefault();
                void submit();
              }
            }}
            aria-invalid={emailInvalid || undefined}
            className={cn(
              emailInvalid &&
                'border-destructive focus-visible:ring-destructive/40',
            )}
          />
          {emailInvalid ? (
            <p role="alert" className="type-caption text-destructive">
              Enter a valid email address, or leave blank.
            </p>
          ) : (
            <p className="type-caption text-muted-ink">
              We&apos;ll use your email only to let you know when this is fixed,
              or if we need more information.{' '}
              <a
                href={WERK_PRIVACY_URL}
                target="_blank"
                rel="noreferrer"
                className="whitespace-nowrap text-ink underline decoration-hairline underline-offset-2 transition-colors hover:decoration-current"
              >
                Privacy Policy
              </a>
            </p>
          )}
        </div>

        {/* Diagnostic report */}
        <div className="grid gap-2">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-1.5">
              <label className="flex cursor-pointer items-center gap-2.5 select-none">
                <input
                  type="checkbox"
                  checked={includeReport}
                  onChange={e => updateIncludeReport(e.target.checked)}
                  className="peer sr-only"
                />
                <span
                  aria-hidden="true"
                  className={cn(
                    'flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-ring/50',
                    includeReport
                      ? 'border-cta bg-cta text-on-cta'
                      : 'border-hairline bg-surface text-transparent',
                  )}
                >
                  <CheckIcon size={11} strokeWidth={3} />
                </span>
                <span className="type-small font-medium text-ink">
                  Include diagnostic report
                </span>
              </label>

              <TooltipProvider delay={150}>
                <Tooltip>
                  <TooltipTrigger
                    type="button"
                    aria-label="About diagnostic reports"
                    className="inline-flex size-5 items-center justify-center rounded-md text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                  >
                    <InfoIcon size={13} />
                  </TooltipTrigger>
                  <TooltipContent side="top" className="max-w-64 text-left">
                    Keys and tokens are removed before sending. Check the report
                    for other private details.
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>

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

        <div className="flex items-start gap-2 rounded-lg border border-hairline-soft bg-surface-soft/75 px-3 py-2 type-caption text-muted-ink">
          <InfoIcon size={14} className="mt-0.5 shrink-0 text-info-ink" />
          <span>{noticeText}</span>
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
            disabled={!canSubmit}
            className="rounded-full px-4"
          >
            {submitting ? <SpinnerIcon size={13} /> : <SendIcon size={13} />}
            Send feedback
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
