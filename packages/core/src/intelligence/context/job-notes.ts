import {jobEnding, type Jobs} from '../../execution/jobs.ts';
import type {NoteSource} from './notes.ts';

/**
 * Tells the agent, once, about background jobs that ended while it wasn't waiting on them: at the start of its next
 * turn, or between steps of the current one.
 */
export function jobNotes(
  jobs: Jobs,
  scriptMode: boolean | (() => boolean) = false,
): NoteSource {
  return {
    id: 'jobs',
    at: ['turn', 'step'],
    // Asking marks the jobs as reported, and the context lists only running ones: left out, they'd never be told.
    withContext: true,
    check() {
      const {jobs: ended, lost} = jobs.takeUnreported();
      if (!ended.length && !lost.length) return undefined;

      const inScriptMode =
        typeof scriptMode === 'function' ? scriptMode() : scriptMode;

      const lines = [
        ...ended.map(
          j =>
            `- ${j.id} (\`${j.command}\`) ${jobEnding(j)}. Its last output:\n${indent(j.last(2000).trimEnd() || '(no output)')}\n  ${
              inScriptMode
                ? `Read more with bg.status("${j.id}") or fs.read("${j.logFile}").`
                : `Read more with command_output or from ${j.logFile}.`
            }`,
        ),
        ...lost.map(
          j =>
            `- ${j.id} (\`${j.command}\`) ended when Boxy closed; how it would have ended isn't known.${j.logFile ? ` What it printed is in ${j.logFile}.` : ''}`,
        ),
      ];

      return {
        key: [...ended, ...lost].map(j => j.id).join(','),
        text: `Background commands that ended:\n${lines.join('\n')}${
          ended.some(j => j.stoppedBy === 'user')
            ? "\nDon't restart a command the user stopped unless they ask."
            : ''
        }`,
      };
    },
  };
}

function indent(text: string): string {
  return text
    .split('\n')
    .map(l => `    ${l}`)
    .join('\n');
}
