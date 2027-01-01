import {MessageSquareIcon} from 'lucide-react';

import {CodeBlock} from '@/components/code-block';
import {languageFor} from '@/components/code-languages';
import {CommentPin} from '@/features/comments/comment-pin';
import type {ReviewMessage, ReviewMessageComment} from '@/lib/review-message';

export function ReviewMessageCard({review}: {review: ReviewMessage}) {
  const n = review.comments.length;

  return (
    <div className="w-full overflow-hidden rounded-[16px] rounded-br-[6px] border border-hairline bg-surface-card">
      <div className="flex items-center gap-2 px-4 pt-3 pb-2 type-small font-medium text-ink">
        <MessageSquareIcon size={14} className="text-muted-ink" />
        Code review
        {n > 0 && (
          <span className="type-caption font-normal text-muted-ink">· {n}</span>
        )}
      </div>
      {review.summary && (
        <p className="px-4 pb-2.5 type-body whitespace-pre-wrap wrap-break-word text-ink">
          {review.summary}
        </p>
      )}
      {n > 0 && (
        <ul className="mx-2 mb-2 divide-y divide-hairline-soft overflow-hidden rounded-[12px] border border-hairline-soft bg-surface">
          {review.comments.map((c, i) => (
            // A sent review never changes
            <DiffCommentItem key={i} index={i + 1} comment={c} />
          ))}
        </ul>
      )}
    </div>
  );
}

/** A sent comment on diff lines: numbered pin, what was said, then the file and lines. */
function DiffCommentItem({
  index = 1,
  comment: c,
}: {
  index?: number;
  comment: ReviewMessageComment;
}) {
  const slash = c.path.lastIndexOf('/');

  return (
    <li className="flex items-start gap-2.5 px-3 py-2.5">
      <div className="mt-[1px]">
        <CommentPin n={index} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="type-small leading-snug whitespace-pre-wrap wrap-break-word text-ink">
          {c.text}
        </p>
        <div className="flex min-w-0 items-baseline gap-2">
          <span
            className="min-w-0 truncate font-mono text-[11.5px]"
            title={c.path}
          >
            <span className="text-muted-ink">{c.path.slice(0, slash + 1)}</span>
            <span className="font-medium text-ink">
              {c.path.slice(slash + 1)}
            </span>
          </span>
          <span className="ml-auto shrink-0 type-caption text-muted-soft">
            {c.lines}
          </span>
        </div>
        <CodeBlock
          code={c.code}
          language={languageFor(c.path)}
          startingLineNumber={c.startLine}
          wrap
          className="max-h-[160px] py-2 text-[12px]"
        />
      </div>
    </li>
  );
}
