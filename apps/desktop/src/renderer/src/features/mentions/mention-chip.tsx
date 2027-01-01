import {FileIcon, FolderIcon, MessageSquareIcon, PlugIcon} from 'lucide-react';
import type {ReactElement} from 'react';

import {FileThemeIcon} from '@/components/file-theme-icon';
import {BotFace} from '@/features/bots/bot-face';
import {ProjectGlyph} from '@/features/workspaces/project-icon';

import {type Mention, mentionText} from './mention';
import {
  chipClass,
  chipLabel,
  chipStyle,
  chipTitle,
  lookup,
} from './mention-chip-style';
import {type MentionDirectory, useMentionDirectory} from './mention-directory';

const KIND_ICON = {
  file: FileIcon,
  folder: FolderIcon,
  thread: MessageSquareIcon,
  app: PlugIcon,
  project: FolderIcon,
  bot: PlugIcon,
};

/** The mention's mark: a bot's face, a project's icon, an app's logo, or the kind's icon. */
export function MentionIcon({
  m,
  dir,
  size,
}: {
  m: Mention;
  dir: MentionDirectory;
  size: number;
}): ReactElement {
  const {bot, project, app} = lookup(m, dir);
  if (m.kind === 'bot')
    return (
      <BotFace
        face={bot?.face}
        shape={bot?.shape}
        size={size + 2}
        seed={m.target}
      />
    );
  if (m.kind === 'project')
    return <ProjectGlyph icon={project?.icon} size={size} />;
  if (app?.icon)
    return (
      <img
        src={app.icon}
        alt=""
        width={size}
        height={size}
        className="inline-block rounded-[3px] object-cover ring-1 ring-black/5"
      />
    );
  const Icon = KIND_ICON[m.kind];
  if (m.kind === 'file' || m.kind === 'folder')
    return (
      <FileThemeIcon
        name={m.target}
        dir={m.kind === 'folder'}
        size={size}
        fallback={<Icon size={size} className="opacity-80" />}
      />
    );

  return <Icon size={size} className="opacity-80" />;
}

/** What's inside a chip: its mark and its name. */
function ChipBody({m, dir}: {m: Mention; dir: MentionDirectory}): ReactElement {
  return (
    <>
      <span className="mr-1 inline-flex -translate-y-px items-center align-middle">
        <MentionIcon m={m} dir={dir} size={13} />
      </span>
      {chipLabel(m)}
    </>
  );
}

/** A mention in a sent message. Copies as its text, like a link chip copies as its URL. */
export function MentionChip({m}: {m: Mention}): ReactElement {
  const dir = useMentionDirectory();

  return (
    <span
      dir="ltr"
      className={chipClass}
      style={chipStyle(m, dir)}
      title={chipTitle(m)}
      data-image-text={mentionText(m)}
    >
      <ChipBody m={m} dir={dir} />
    </span>
  );
}
