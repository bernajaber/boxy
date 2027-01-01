import type {MessageIntent} from '@n8n-werk/protocol';
import {DEFAULT_BOARD_STAGES} from '@n8n-werk/protocol/host-api/board';

interface BoardStageStateSnapshot {
  currentStageId: string;
  status: string;
  stages: {
    id: string;
    name: string;
    bots: string[];
  }[];
}

export interface BoardStageMessageInfo {
  stageName: string;
  fromStageName?: string;
  sentBack: boolean;
  checkIn?: boolean;
  checkInFailed?: boolean;
  reason?: string;
  /** Snapshot of the board pipeline, bots per stage, and current position when this message was sent. */
  boardState?: BoardStageStateSnapshot;
  /** The user's task prompt when a new card is created on the board, separate from stage boilerplate. */
  userPrompt?: string;
  /** The stage instructions appended after the board header or user prompt, if any. */
  prompt: string;
}

const MOVED_RE = /^\[Board: moved to (.+)\](?:\r?\n|$)\s*/;
const SENT_BACK_RE = /^\[Board: sent back from (.+?) to (.+)\](?:\r?\n|$)\s*/;
const CHECK_IN_RE =
  /^\[Board: all stage bots have checked in for (.+)\](?:\r?\n|$)\s*/;

const CHECK_IN_FAILED_RE =
  /^\[Board: stage bot review finished with failures for (.+)\](?:\r?\n|$)\s*/;

const BOARD_STATE_BLOCK_RE =
  /\[Board state\]\r?\n([\s\S]*?)\r?\n\[\/Board state\](?:\r?\n)*/;

const REASON_LABEL_RE = /^Reason:\s*/;
const REASON_BLOCK_RE = /^Reason:\s*([\s\S]*?)(?:\r?\n\r?\n|$)/;
const STAGE_BOTS_FOOTER_RE =
  /^(?:\r?\n\r?\n)When you finish your work for (.+?), end your turn without calling (?:werk_board|loop_board) move yet so the stage bots can review it\. After (?:they|all stage bots) check in, [\s\S]+$/;

const TRAILING_STAGE_BOTS_FOOTER_RE =
  /(?:\r?\n\r?\n)(When you finish your work for (.+?), end your turn without calling (?:werk_board|loop_board) move yet so the stage bots can review it\. After (?:they|all stage bots) check in, [\s\S]+)$/;

function stripBoardStateBlock(text: string): {
  rest: string;
  parsedState?: BoardStageStateSnapshot;
} {
  const match = BOARD_STATE_BLOCK_RE.exec(text);
  if (!match) return {rest: text};

  const body = match[1] ?? '';
  let status = 'working';
  let currentStageId = '';
  const stages: BoardStageStateSnapshot['stages'] = [];

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (line.startsWith('Current:')) {
      const m = /^Current:\s*(.+?)\s*\(([^)]+)\)\s*$/.exec(line);
      if (m) status = m[2]!.trim();
      continue;
    }

    const stageMatch =
      /^-\s+(.+?)(\s+\[current\])?\s+\(bots:\s*(.+?)\)\s*$/.exec(line);

    if (stageMatch) {
      const name = stageMatch[1]!.trim();
      const id = name.toLowerCase().replace(/\s+/g, '-');
      const isCurrent = Boolean(stageMatch[2]);
      const botsRaw = stageMatch[3]!.trim();
      const bots =
        botsRaw === 'none'
          ? []
          : botsRaw
              .split(',')
              .map(b => b.trim())
              .filter(Boolean);

      stages.push({id, name, bots});
      if (isCurrent) currentStageId = id;
    }
  }

  const before = text.slice(0, match.index).trimEnd();
  const after = text.slice(match.index + match[0].length).trimStart();
  const rest = before && after ? `${before}\n\n${after}` : before || after;

  return {
    rest,
    ...(stages.length > 0 && {
      parsedState: {
        currentStageId: currentStageId || stages[0]!.id,
        status,
        stages,
      },
    }),
  };
}

function stripExactHeader(rest: string, header: string): string | null {
  if (!rest.startsWith(header)) return null;
  const after = rest.slice(header.length);
  if (after.length > 0 && !/^\s/.test(after)) return null;

  return after.replace(/^\s*/, '');
}

const LEGACY_PREPARE_PROMPT = [
  'Before writing production code, establish high-confidence baseline evidence for the builder.',
  '',
  '- Bug fixes: reproduce the issue up to 3 ways: automated tests, standalone scripts, and the actual running app (stronger with all 3). Capture baseline failure evidence (logs, stack traces, screenshots, or outputs).',
  '- New features: scour the codebase and connected knowledge bases to gather all relevant context, constraints, prior decisions, and edge cases needed to design the feature.',
  '',
  'In both cases, return with clear confidence and concrete evidence. Address any relevant challenges or gaps raised by stage bots before moving on. When ready, move this thread to Build with loop_board.',
].join('\n');

const LEGACY_PROOF_PROMPT = [
  'Collect concrete before/after proof for human review: videos, screenshots, interactive previews, benchmarks, and check or test outputs. Visual proof is essential for the end user to agree that the change actually fixes their issue.',
  '',
  'For any UI, visual, or user-facing behavior change, showcase before/after videos, screenshots, or an interactive comparison in a live preview card using show_page (build a folder in this thread’s pages folder with the video/image assets and an index.html comparison page, then pass dir to show_page) so the user can watch and inspect the fix directly in the UI. Pair it with show_view for scannable check results, metrics, and clickable links, and use interactive show_page previews or other UI elements whenever they help the user verify the outcome. Do not rely on prose or metrics tables alone when the user needs to see the behavior.',
  '',
  'Keep accompanying text brief and clear without unnecessary prose, with easy access to links, file paths, assets, or other evidence. Address any gaps raised by stage bots, then call loop_board with action "move" to mark the task done.',
].join('\n');

function parseLegacyBoardTaskMessage(
  trimmed: string,
): BoardStageMessageInfo | null {
  const candidates = [
    ...DEFAULT_BOARD_STAGES.flatMap(s => {
      const prompt = s.prompt.trim();
      const legacy = prompt
        .replace(/\bwerk_board\b/g, 'loop_board')
        .replace(/\boutside Boxy\b/g, 'outside Loop');

      return legacy !== prompt
        ? [
            {name: s.name, prompt},
            {name: s.name, prompt: legacy},
          ]
        : [{name: s.name, prompt}];
    }),
    {name: 'Prepare', prompt: LEGACY_PREPARE_PROMPT},
    {name: 'Proof', prompt: LEGACY_PROOF_PROMPT},
  ];

  for (const stage of candidates) {
    const stagePrompt = stage.prompt;
    if (!stagePrompt) continue;

    // Match `<userPrompt>\n\n<stage.prompt>` optionally followed by the stage-bots review footer.
    for (const sep of ['\n\n', '\r\n\r\n']) {
      const needle = `${sep}${stagePrompt}`;
      const idx = trimmed.indexOf(needle);
      if (idx <= 0) continue;

      const userPrompt = trimmed.slice(0, idx).trim();
      if (!userPrompt) continue;

      const afterStagePrompt = trimmed.slice(idx + needle.length);

      if (afterStagePrompt.length === 0) {
        return {
          stageName: stage.name,
          sentBack: false,
          userPrompt,
          prompt: stagePrompt,
        };
      }

      const footerMatch = STAGE_BOTS_FOOTER_RE.exec(afterStagePrompt);

      if (footerMatch && footerMatch[1] === stage.name) {
        return {
          stageName: stage.name,
          sentBack: false,
          userPrompt,
          prompt: trimmed.slice(idx + sep.length).trim(),
        };
      }
    }
  }

  const botsOnlyMatch = TRAILING_STAGE_BOTS_FOOTER_RE.exec(trimmed);

  if (botsOnlyMatch && botsOnlyMatch.index > 0) {
    const userPrompt = trimmed.slice(0, botsOnlyMatch.index).trim();
    const stageName = botsOnlyMatch[2]?.trim();

    if (userPrompt && stageName) {
      return {
        stageName,
        sentBack: false,
        userPrompt,
        prompt: botsOnlyMatch[1]!.trim(),
      };
    }
  }

  return null;
}

function stripReason(
  rest: string,
  expectedReason?: string,
): {reason?: string; rest: string} {
  const labelMatch = REASON_LABEL_RE.exec(rest);
  if (!labelMatch) return {rest};

  const trimmedExpected = expectedReason?.trim();

  if (trimmedExpected) {
    const afterLabel = rest.slice(labelMatch[0].length);

    if (afterLabel.startsWith(trimmedExpected)) {
      return {
        reason: trimmedExpected,
        rest: afterLabel.slice(trimmedExpected.length).replace(/^\s*/, ''),
      };
    }
  }

  const blockMatch = REASON_BLOCK_RE.exec(rest);

  if (blockMatch) {
    const parsed = blockMatch[1]?.trim();

    return {
      reason: parsed || undefined,
      rest: rest.slice(blockMatch[0].length).replace(/^\s*/, ''),
    };
  }

  return {rest};
}

/**
 * Extracts structured board-stage transition metadata from either a `board` message intent
 * or a legacy `[Board: moved to …]` / `[Board: sent back from … to …]` message text.
 */
export function parseBoardStageMessage(
  text: string,
  intent?: MessageIntent,
): BoardStageMessageInfo | null {
  if (intent && intent.kind !== 'board') return null;

  const trimmed = text.trim();

  if (intent?.kind === 'board') {
    const userPrompt = intent.userPrompt?.trim() || undefined;

    if (userPrompt) {
      const stripped = stripExactHeader(trimmed, userPrompt);
      const {rest, parsedState} = stripBoardStateBlock((stripped ?? '').trim());
      const boardState = intent.boardState ?? parsedState;

      return {
        stageName: intent.stageName,
        fromStageName: intent.fromStageName,
        sentBack: false,
        ...(boardState && {boardState}),
        userPrompt,
        prompt: rest.trim(),
      };
    }

    let rest = trimmed;
    let parsedFromStageName: string | undefined;
    let parsedSentBack = false;
    let parsedCheckIn = false;
    let parsedCheckInFailed = false;

    const exactHeaders: string[] = [];

    if (intent.checkInFailed) {
      exactHeaders.push(
        `[Board: stage bot review finished with failures for ${intent.stageName}]`,
      );
    }

    if (intent.checkIn) {
      exactHeaders.push(
        `[Board: all stage bots have checked in for ${intent.stageName}]`,
      );
    }

    if (intent.sentBack && intent.fromStageName) {
      exactHeaders.push(
        `[Board: sent back from ${intent.fromStageName} to ${intent.stageName}]`,
      );
    }

    exactHeaders.push(`[Board: moved to ${intent.stageName}]`);

    let strippedHeader = false;

    for (const header of exactHeaders) {
      const stripped = stripExactHeader(rest, header);

      if (stripped !== null) {
        if (
          header.startsWith(
            '[Board: stage bot review finished with failures for ',
          )
        ) {
          parsedCheckInFailed = true;
        } else if (
          header.startsWith('[Board: all stage bots have checked in for ')
        ) {
          parsedCheckIn = true;
        }

        rest = stripped;
        strippedHeader = true;
        break;
      }
    }

    if (!strippedHeader) {
      const checkInFailedMatch = CHECK_IN_FAILED_RE.exec(rest);

      if (checkInFailedMatch) {
        parsedCheckInFailed = true;
        rest = rest.slice(checkInFailedMatch[0].length);
      } else {
        const checkInMatch = CHECK_IN_RE.exec(rest);

        if (checkInMatch) {
          parsedCheckIn = true;
          rest = rest.slice(checkInMatch[0].length);
        } else {
          const sentBackMatch = SENT_BACK_RE.exec(rest);

          if (sentBackMatch) {
            parsedSentBack = true;
            parsedFromStageName = sentBackMatch[1]?.trim();
            rest = rest.slice(sentBackMatch[0].length);
          } else {
            const movedMatch = MOVED_RE.exec(rest);

            if (movedMatch) {
              rest = rest.slice(movedMatch[0].length);
            }
          }
        }
      }
    }

    const sentBack = Boolean(intent.sentBack ?? parsedSentBack);
    const checkInFailed = Boolean(intent.checkInFailed ?? parsedCheckInFailed);
    const checkIn = !checkInFailed && Boolean(intent.checkIn ?? parsedCheckIn);
    let parsedReason: string | undefined;

    if (sentBack || intent.reason) {
      const stripped = stripReason(rest, intent.reason);
      parsedReason = stripped.reason;
      rest = stripped.rest;
    }

    const {rest: withoutState, parsedState} = stripBoardStateBlock(rest);
    const boardState = intent.boardState ?? parsedState;

    return {
      stageName: intent.stageName,
      fromStageName: intent.fromStageName ?? parsedFromStageName,
      sentBack,
      ...(checkIn && {checkIn: true}),
      ...(checkInFailed && {checkInFailed: true}),
      ...(boardState && {boardState}),
      reason: intent.reason ?? parsedReason,
      prompt: withoutState.trim(),
    };
  }

  const checkInFailedMatch = CHECK_IN_FAILED_RE.exec(trimmed);

  if (checkInFailedMatch) {
    const stageName = checkInFailedMatch[1]?.trim();
    if (!stageName) return null;
    const {rest, parsedState} = stripBoardStateBlock(
      trimmed.slice(checkInFailedMatch[0].length).trim(),
    );

    return {
      stageName,
      sentBack: false,
      checkInFailed: true,
      ...(parsedState && {boardState: parsedState}),
      prompt: rest.trim(),
    };
  }

  const checkInMatch = CHECK_IN_RE.exec(trimmed);

  if (checkInMatch) {
    const stageName = checkInMatch[1]?.trim();
    if (!stageName) return null;
    const {rest, parsedState} = stripBoardStateBlock(
      trimmed.slice(checkInMatch[0].length).trim(),
    );

    return {
      stageName,
      sentBack: false,
      checkIn: true,
      ...(parsedState && {boardState: parsedState}),
      prompt: rest.trim(),
    };
  }

  const sentBackMatch = SENT_BACK_RE.exec(trimmed);

  if (sentBackMatch) {
    const fromStageName = sentBackMatch[1]?.trim();
    const stageName = sentBackMatch[2]?.trim();

    if (!stageName) return null;

    const {reason, rest: afterReason} = stripReason(
      trimmed.slice(sentBackMatch[0].length),
    );

    const {rest, parsedState} = stripBoardStateBlock(afterReason);

    return {
      stageName,
      fromStageName,
      sentBack: true,
      ...(parsedState && {boardState: parsedState}),
      reason,
      prompt: rest.trim(),
    };
  }

  const movedMatch = MOVED_RE.exec(trimmed);

  if (movedMatch) {
    const stageName = movedMatch[1]?.trim();
    if (!stageName) return null;

    const {rest, parsedState} = stripBoardStateBlock(
      trimmed.slice(movedMatch[0].length).trim(),
    );

    return {
      stageName,
      sentBack: false,
      ...(parsedState && {boardState: parsedState}),
      prompt: rest.trim(),
    };
  }

  return parseLegacyBoardTaskMessage(trimmed);
}
