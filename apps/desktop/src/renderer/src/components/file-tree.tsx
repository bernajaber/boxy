import {FileThemeIcon} from '@/components/file-theme-icon';
import {ChevronRightIcon, FileIcon, FolderIcon} from '@/components/icons';
import {cn} from '@/lib/utils';

interface Dir {
  name: string;
  dirs: Map<string, Dir>;
  files: string[];
  count: number;
}

const newDir = (name: string): Dir => ({
  name,
  dirs: new Map(),
  files: [],
  count: 0,
});

function build(paths: string[]): Dir {
  const root = newDir('');

  for (const path of paths) {
    const parts = path.split('/').filter(Boolean);
    const file = parts.pop();
    if (!file) continue;
    let dir = root;
    dir.count++;

    for (const part of parts) {
      let next = dir.dirs.get(part);

      if (!next) {
        next = newDir(part);
        dir.dirs.set(part, next);
      }

      next.count++;
      dir = next;
    }

    dir.files.push(file);
  }

  return root;
}

/** Folds single-folder chains ("src" > "renderer" > "src") into one row, like editor explorers do. */
function compact(dir: Dir): Dir {
  let d = dir;

  while (d.files.length === 0 && d.dirs.size === 1) {
    const [only] = d.dirs.values();
    d = {...only!, name: d.name ? `${d.name}/${only!.name}` : only!.name};
  }

  return {...d, dirs: new Map([...d.dirs].map(([k, v]) => [k, compact(v)]))};
}

const byName = (a: string, b: string) =>
  a.localeCompare(b, undefined, {numeric: true});

/** Small listings open fully; big ones open only the top level so the shape is visible at a glance. */
const OPEN_ALL_BELOW = 40;

const ROW =
  'flex h-6 items-center gap-1.5 rounded-(--radius-xs) px-1.5 whitespace-nowrap text-body';

const NOTE = 'mx-1.5 mt-1.5 mb-0.5 type-caption text-muted-ink';

function Entries({
  dir,
  depth,
  openAll,
}: {
  dir: Dir;
  depth: number;
  openAll: boolean;
}) {
  const dirs = [...dir.dirs.values()].sort((a, b) => byName(a.name, b.name));
  const files = [...dir.files].sort(byName);

  return (
    <ul
      className={cn(
        'm-0 list-none p-0',
        depth > 0 && 'ml-[11px] border-l border-hairline pl-2',
      )}
    >
      {dirs.map(d => (
        <li key={d.name}>
          <details open={openAll || depth === 0}>
            <summary
              className={cn(
                ROW,
                'cursor-pointer list-none text-ink hover:bg-floor-hover [&::-webkit-details-marker]:hidden',
              )}
            >
              <ChevronRightIcon
                size={11}
                className="shrink-0 text-muted-soft transition-transform duration-(--duration-fast) ease-(--ease-out) [[open]>summary>&]:rotate-90"
              />
              <FileThemeIcon
                name={d.name}
                dir
                size={13}
                fallback={
                  <FolderIcon size={13} className="shrink-0 text-muted-ink" />
                }
              />
              <span className="overflow-hidden text-ellipsis">{d.name}</span>
              <span className="ml-auto pl-3 type-caption text-muted-soft tabular-nums">
                {d.count}
              </span>
            </summary>
            <Entries dir={d} depth={depth + 1} openAll={openAll} />
          </details>
        </li>
      ))}
      {files.map(f => (
        <li key={f} className={cn(ROW, 'pl-[23px]')}>
          <FileThemeIcon
            name={f}
            size={13}
            fallback={
              <FileIcon size={13} className="shrink-0 text-muted-soft" />
            }
          />
          <span className="overflow-hidden text-ellipsis">{f}</span>
        </li>
      ))}
    </ul>
  );
}

/** list_files output is one path per line, with notes such as "[N more files not shown]" before or after them. */
export function FileTree({
  output,
  className,
}: {
  output: string;
  className?: string;
}) {
  const lines = output.split('\n').map(l => l.trim());
  // Older threads hold notes that were cut short.
  const isNote = (l: string) => /^\[.*[\]…]$/.test(l);
  const paths = lines.filter(l => l && !isNote(l) && l !== '(no files)');
  const notes = lines.filter(isNote).map(l => (
    <p key={l} className={NOTE}>
      {l.slice(1, -1)}
    </p>
  ));

  if (paths.length === 0)
    return (
      <div className={className}>
        <p className={NOTE}>No files</p>
        {notes}
      </div>
    );

  const root = build(paths);
  root.dirs = new Map([...root.dirs].map(([k, v]) => [k, compact(v)]));

  return (
    <div
      className={cn(
        'max-h-[360px] overflow-auto rounded-(--radius-control) border border-hairline-soft bg-surface-soft p-1.5 type-small',
        className,
      )}
    >
      <Entries dir={root} depth={0} openAll={paths.length < OPEN_ALL_BELOW} />
      {notes}
    </div>
  );
}
