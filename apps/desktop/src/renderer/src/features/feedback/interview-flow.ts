import type {TelemetryEventMap, TelemetryEventName} from '@n8n-werk/telemetry';

type InterviewEvent = Extract<TelemetryEventName, `user_interview_${string}`>;

type Track = <E extends InterviewEvent>(
  event: E,
  properties: TelemetryEventMap[E],
  flowId: string,
) => void;

/** Whether the one-time user interview notice should be scheduled. */
export function shouldPromptInterview({
  enabled,
  ready,
  wasOnboarding,
  asked,
}: {
  enabled: boolean;
  ready: boolean;
  wasOnboarding: boolean;
  asked: boolean;
}): boolean {
  return enabled && ready && !wasOnboarding && !asked;
}

/** Where the form was opened from: the one-time notice, or Send feedback. */
export type InterviewSource = 'prompt' | 'feedback';

/** One pass through the form, from opening it to its end. */
interface FormPass {
  id: string;
  source: InterviewSource;
  submitting: boolean;
  closed: boolean;
  failed: boolean;
}

/**
 * Tracks how far someone gets in signing up for a user interview. Each pass, from the notice or the opened form to its
 * end, has a random ID of its own, so its events make a funnel without saying whose install it was.
 */
export function createInterviewFlow(track: Track) {
  let promptId: string | null = null;
  let form: FormPass | null = null;

  const abandon = (pass: FormPass) =>
    track(
      'user_interview_form_abandoned',
      {source: pass.source, submit_failed: pass.failed},
      pass.id,
    );

  /** While a sign-up is being sent, its result decides how the pass ended. */
  const leaveForm = () => {
    if (!form) return;
    if (form.submitting) form.closed = true;
    else abandon(form);
    form = null;
  };

  return {
    promptShown() {
      promptId = crypto.randomUUID();
      track('user_interview_prompt_shown', {}, promptId);
    },

    /** Does nothing once the notice was answered, so it's safe to call whenever the notice goes. */
    promptDismissed(how: 'no_thanks' | 'closed') {
      if (!promptId) return;
      track('user_interview_prompt_dismissed', {how}, promptId);
      promptId = null;
    },

    formOpened(source: InterviewSource) {
      if (form && !form.submitting) return;
      leaveForm();

      const id =
        source === 'prompt' && promptId ? promptId : crypto.randomUUID();

      if (source === 'prompt') promptId = null;
      form = {id, source, submitting: false, closed: false, failed: false};
      track('user_interview_form_opened', {source}, id);
    },

    /** Returns where to report the result, so it counts for this pass even if the form was opened again meanwhile. */
    submitting() {
      const pass = form;
      if (pass) pass.submitting = true;

      return {
        failed() {
          if (!pass) return;
          pass.submitting = false;
          pass.failed = true;
          if (pass.closed) abandon(pass);
        },

        completed() {
          // Signing up answers a notice that's still showing.
          promptId = null;
          if (!pass) return;
          track(
            'user_interview_form_completed',
            {source: pass.source},
            pass.id,
          );

          if (form === pass) form = null;
        },
      };
    },

    /** The form was closed or left. */
    formClosed: leaveForm,
  };
}
