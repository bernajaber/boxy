import {WERK_PRIVACY_URL} from '@n8n-werk/protocol/constants';
import {CheckCircle2Icon, CircleAlertIcon, SendIcon} from 'lucide-react';
import {useRef, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {Label} from '@/components/ui/label';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {dismissNotice} from '@/lib/notify';
import {isShortcut, shortcutHint} from '@/lib/shortcuts';

import {CategoryTabs} from './category-tabs';
import {closeFeedback, type FeedbackTopic} from './feedback-store';
import {
  INTERVIEW_NOTICE_ID,
  interviewFlow,
  markInterviewAsked,
} from './interview';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The Send feedback dialog's User interview tab: a name and email to be contacted on, and nothing else. */
export function InterviewForm({
  onSelectTopic,
}: {
  onSelectTopic: (topic: FeedbackTopic) => void;
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  // One ID across retries of the same details, so the workflow stores them once.
  const submissionId = useRef<string | null>(null);

  const ready = Boolean(name.trim()) && EMAIL.test(email.trim());

  const edit = (set: (value: string) => void, value: string) => {
    set(value);
    setError(null);
    submissionId.current = null;
  };

  const submit = async () => {
    if (!ready || submitting) return;
    setSubmitting(true);
    setError(null);
    const attempt = interviewFlow.submitting();
    submissionId.current ??= crypto.randomUUID();
    let problem: string | null;

    try {
      const result = await host.requestInterview({
        name: name.trim(),
        email: email.trim(),
        submissionId: submissionId.current,
      });

      problem =
        result.status === 'submitted'
          ? null
          : (result.message ??
            "Couldn't send your details. Check your connection and try again.");
    } catch (err) {
      problem = ipcErrorMessage(err);
    }

    setSubmitting(false);

    if (problem) {
      attempt.failed();
      setError(problem);

      return;
    }

    attempt.completed();
    markInterviewAsked();
    dismissNotice(INTERVIEW_NOTICE_ID);
    setSent(true);
  };

  if (sent)
    return (
      <>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CheckCircle2Icon className="size-4 text-[#2f7346] dark:text-[#3c8f55]" />
            Thanks for signing up
          </DialogTitle>
          <DialogDescription>
            We&apos;ll email you to find a time for the interview.
          </DialogDescription>
        </DialogHeader>

        <DialogFooter>
          <Button size="sm" onClick={() => closeFeedback()}>
            Done
          </Button>
        </DialogFooter>
      </>
    );

  return (
    <form
      className="contents"
      onSubmit={e => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={e => {
        if (isShortcut('submit-field', e)) {
          e.preventDefault();
          void submit();
        }
      }}
    >
      <DialogHeader>
        <DialogTitle>Send feedback</DialogTitle>
      </DialogHeader>

      <CategoryTabs
        selected="interview"
        disabled={submitting}
        onSelect={onSelectTopic}
      />

      <div className="grid gap-4">
        <p className="type-small text-body">
          Tell us what&apos;s working for you in Boxy and what isn&apos;t. Leave
          your details and we&apos;ll email you to find a time.
        </p>
        <div className="grid gap-1.5">
          <Label htmlFor="interview-name">Name</Label>
          <Input
            id="interview-name"
            autoComplete="name"
            autoFocus
            maxLength={200}
            readOnly={submitting}
            value={name}
            onChange={e => edit(setName, e.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="interview-email">Email</Label>
          <Input
            id="interview-email"
            type="email"
            autoComplete="email"
            maxLength={254}
            readOnly={submitting}
            value={email}
            onChange={e => edit(setEmail, e.target.value)}
          />
        </div>
        {/* Agreed with Legal; don't reword without them. */}
        <p className="type-caption text-muted-ink">
          We use your name and email only to contact you about a user interview.{' '}
          <a
            href={WERK_PRIVACY_URL}
            target="_blank"
            rel="noreferrer"
            className="whitespace-nowrap text-ink underline decoration-hairline underline-offset-2 transition-colors hover:decoration-current"
          >
            Privacy Policy
          </a>
        </p>
      </div>

      {error && (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <DialogFooter
        keys={[
          [shortcutHint('submit-field', '↵') ?? '↵', 'Sign up'],
          ['esc', 'Cancel'],
        ]}
      >
        <Button
          type="submit"
          size="sm"
          disabled={!ready || submitting}
          className="rounded-full bg-cta px-4 text-cta-ink hover:bg-cta/90 hover:text-cta-ink"
        >
          {submitting ? <SpinnerIcon size={13} /> : <SendIcon size={13} />}
          Sign up
        </Button>
      </DialogFooter>
    </form>
  );
}
