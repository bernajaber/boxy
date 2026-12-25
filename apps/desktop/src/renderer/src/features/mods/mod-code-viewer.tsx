import type {ModFile} from '@n8n-werk/protocol/host-api/mods';
import {CheckIcon, CopyIcon} from 'lucide-react';
import {useRef, useState} from 'react';

import {CodeBlock} from '@/components/code-block';
import {languageFor} from '@/components/code-languages';
import {cn} from '@/lib/utils';

export function ModCodeViewer({
  files,
  className,
}: {
  files: readonly ModFile[];
  className?: string;
}) {
  const [active, setActive] = useState(0);
  const [copied, setCopied] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  if (files.length === 0) {
    return (
      <p className="py-6 text-center type-caption text-muted-ink">
        No readable source files in this mod folder.
      </p>
    );
  }

  const activeIdx = Math.min(active, files.length - 1);
  const current = files[activeIdx]!;

  async function copy() {
    try {
      await navigator.clipboard.writeText(current.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable.
    }
  }

  function handleTabKeyDown(e: React.KeyboardEvent, idx: number) {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % files.length;
    else if (e.key === 'ArrowLeft')
      nextIdx = (idx - 1 + files.length) % files.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = files.length - 1;

    if (nextIdx !== null) {
      e.preventDefault();
      setActive(nextIdx);
      tabRefs.current[nextIdx]?.focus();
    }
  }

  return (
    <div
      className={cn(
        'flex flex-col overflow-hidden rounded-(--radius-control) border border-hairline-soft bg-code-bg',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-hairline-soft bg-surface-soft/50 px-2">
        <div
          role="tablist"
          aria-label="Mod files"
          className="flex min-w-0 items-center gap-0.5 overflow-x-auto"
        >
          {files.map((file, i) => {
            const selected = i === activeIdx;

            return (
              <button
                key={file.name}
                ref={el => {
                  tabRefs.current[i] = el;
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActive(i)}
                onKeyDown={e => handleTabKeyDown(e, i)}
                className={cn(
                  'relative shrink-0 cursor-pointer rounded-(--radius-xs) px-2 py-1.5 font-mono type-caption transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring',
                  selected
                    ? 'font-medium text-ink after:absolute after:inset-x-1.5 after:bottom-0 after:h-[2px] after:bg-ink'
                    : 'text-muted-ink hover:text-ink',
                )}
              >
                {file.name}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => void copy()}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-(--radius-xs) px-1.5 py-0.5 type-caption text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          title="Copy file contents"
        >
          {copied ? (
            <>
              <CheckIcon size={11} className="text-success-ink" />
              Copied
            </>
          ) : (
            <>
              <CopyIcon size={11} />
              Copy
            </>
          )}
        </button>
      </div>
      <CodeBlock
        code={current.content}
        language={languageFor(current.name)}
        className="max-h-[420px] rounded-none border-0 bg-transparent p-3 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
        preProps={{
          role: 'region',
          tabIndex: 0,
          'aria-label': `${current.name} source code`,
        }}
      />
    </div>
  );
}
