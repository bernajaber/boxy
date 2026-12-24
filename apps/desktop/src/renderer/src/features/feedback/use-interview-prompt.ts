import {useEffect, useRef} from 'react';

import {dismissNotice, showNotice} from '@/lib/notify';

import {openFeedback} from './feedback-store';
import {
  INTERVIEW_NOTICE_ID,
  interviewAsked,
  interviewFlow,
  markInterviewAsked,
} from './interview';

/** Lets the app settle first, and setup show after a factory reset, which is only known a moment after loading. */
const DELAY_MS = 3000;

/**
 * Asks once, ever, whether the user would do an interview. Someone who has just been through setup has nothing to say
 * about the app yet, so they're asked the next time they open it.
 */
export function useInterviewPrompt({
  ready,
  onboarding,
}: {
  ready: boolean;
  onboarding: boolean;
}): void {
  const wasOnboarding = useRef(false);

  useEffect(() => {
    if (onboarding) wasOnboarding.current = true;
    if (!ready || wasOnboarding.current || interviewAsked()) return;

    const timer = setTimeout(() => {
      // Another window may have asked meanwhile.
      if (interviewAsked()) return;
      markInterviewAsked();
      interviewFlow.promptShown();
      showNotice({
        id: INTERVIEW_NOTICE_ID,
        sticky: true,
        tone: 'info',
        title: 'Help us improve Boxy',
        lines: ["We'd love to do a user interview with you."],
        actions: [
          {
            label: 'Sign up',
            primary: true,
            onClick: () => {
              openFeedback('interview', 'prompt');
              dismissNotice(INTERVIEW_NOTICE_ID);
            },
          },
          {
            label: 'No thanks',
            onClick: () => {
              interviewFlow.promptDismissed('no_thanks');
              dismissNotice(INTERVIEW_NOTICE_ID);
            },
          },
        ],
        onDismiss: () => interviewFlow.promptDismissed('closed'),
      });
    }, DELAY_MS);

    return () => clearTimeout(timer);
  }, [ready, onboarding]);
}
