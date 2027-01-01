import type {FeedbackCategory} from '@n8n-werk/protocol/host-api/feedback';

import {interviewFlow} from './interview';
import type {InterviewSource} from './interview-flow';

/** What the dialog is open for: a kind of feedback, or signing up for a user interview. */
export type FeedbackTopic = FeedbackCategory | 'interview';

interface FeedbackState {
  open: boolean;
  category: FeedbackTopic;
  /** Increments on each open so the dialog starts fresh while keeping its mount clean. */
  nonce: number;
}

let state: FeedbackState = {open: false, category: 'bug', nonce: 0};

function set(patch: Partial<FeedbackState>): void {
  state = {...state, ...patch};
}

export function openFeedback(
  category: FeedbackTopic = 'bug',
  interviewSource: InterviewSource = 'feedback',
): void {
  set({open: true, category, nonce: state.nonce + 1});
  if (category === 'interview') interviewFlow.formOpened(interviewSource);
  else interviewFlow.formClosed();
}
