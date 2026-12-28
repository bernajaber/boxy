import {readdir, readFile, realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  Sandbox,
  SkillInfo,
  SkillScope,
  SkillsView,
} from '@n8n-werk/protocol';

/** The folder, inside a project folder or the home folder, holding one folder per skill. */
const SKILL_FOLDER = path.join('.agents', 'skills');

export interface SkillRoot {
  dir: string;
  scope: SkillScope;
  /** `dir` as the user would recognize it. */
  label: string;
  /** Plugin the skills come from; it prefixes their names, e.g. `eng:code-review`. */
  namespace?: string;
  /** When set, the root lives inside this sandbox rather than on the host filesystem. */
  sandbox?: Pick<Sandbox, 'readDir' | 'readFile'>;
}

/** What the app's own skills folder is called where the user sees it. */
const APP_SKILLS_LABEL = 'Boxy';
/** What the folder of the project's learned skills is called where the user sees it. */
const LEARNED_SKILLS_LABEL = 'Learned by Boxy';

/**
 * Where to look for skills: the ones shipped with the app (`appDir`, when it has any), the home folder's, the ones the
 * agent learned for the project (`learnedDir`, kept by the host), then each project folder's.
 */
export function skillRoots(
  projectDirs: readonly string[],
  home: string | null = os.homedir(),
  appDir?: string,
  learnedDir?: string,
  sandbox?: Pick<Sandbox, 'mounts' | 'readDir' | 'readFile'>,
  extraGlobalRoots?: readonly SkillRoot[],
): SkillRoot[] {
  const tilde = (p: string) =>
    home !== null && (p === home || p.startsWith(home + path.sep))
      ? `~${p.slice(home.length)}`
      : p;

  const globalDir = path.join(home ?? os.homedir(), SKILL_FOLDER);
  const roots: SkillRoot[] = [
    ...(appDir
      ? [{dir: appDir, scope: 'app' as const, label: APP_SKILLS_LABEL}]
      : []),
    ...(home !== null
      ? [
          {dir: globalDir, scope: 'global' as const, label: tilde(globalDir)},
          ...(extraGlobalRoots ?? []),
        ]
      : []),
    ...(learnedDir
      ? [
          {
            dir: learnedDir,
            scope: 'learned' as const,
            label: LEARNED_SKILLS_LABEL,
          },
        ]
      : []),
  ];

  if (sandbox) {
    const multi = sandbox.mounts.length > 1;

    for (const m of sandbox.mounts) {
      const dir = path.posix.join(m.path, '.agents', 'skills');
      const label = multi
        ? path.posix.join(m.name, '.agents', 'skills')
        : '.agents/skills';

      roots.push({dir, scope: 'workspace', label, sandbox});
    }

    return roots;
  }

  for (const project of projectDirs) {
    const dir = path.join(project, SKILL_FOLDER);
    // A project folder that is the home folder would list the global skills again,
    // or load them as project skills when home skills are disabled.
    if (dir === globalDir) continue;
    const label =
      projectDirs.length > 1
        ? path.join(path.basename(project), SKILL_FOLDER)
        : SKILL_FOLDER;

    roots.push({dir, scope: 'workspace', label});
  }

  return roots;
}

/**
 * Every skill in `roots`, in their order and by name within each. A skill reached through several roots,
 * e.g. by a symlink from one project's `.agents/skills` to another's, is listed once.
 */
export async function listSkills(
  workspaceId: string | null,
  roots: readonly SkillRoot[],
): Promise<SkillsView> {
  const skills: SkillInfo[] = [];
  const problems: SkillsView['problems'] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    let entries: string[];

    try {
      entries = root.sandbox
        ? (await root.sandbox.readDir(root.dir))
            .map(e => e.name)
            .filter(e => !e.startsWith('.'))
            .sort()
        : (await readdir(root.dir)).filter(e => !e.startsWith('.')).sort();
    } catch {
      continue;
    }

    for (const entry of entries) {
      const file = root.sandbox
        ? path.posix.join(root.dir, entry, 'SKILL.md')
        : path.join(root.dir, entry, 'SKILL.md');

      let text: string;
      let real: string;

      try {
        if (root.sandbox) {
          text = await root.sandbox.readFile(file);
          real = file;
        } else {
          text = await readFile(file, 'utf8');
          real = await realpath(file);
        }
      } catch {
        continue;
      }

      if (seen.has(real)) continue;
      seen.add(real);
      const parsed = parseSkill(text, entry);
      if ('error' in parsed) problems.push({file, error: parsed.error});
      else
        skills.push({
          ...parsed,
          name:
            root.namespace && !parsed.name.includes(':')
              ? `${root.namespace}:${parsed.name}`
              : parsed.name,
          scope: root.scope,
          file,
          location: root.label,
        });
    }
  }

  const folders = (scope: SkillScope) =>
    roots.filter(r => r.scope === scope).map(r => r.label);

  return {
    workspaceId,
    skills,
    problems,
    globalFolders: folders('global'),
    workspaceFolders: folders('workspace'),
  };
}

const PREVIEW_LINES = 16;
const PREVIEW_CHARS = 1200;

/**
 * The name and description from a `SKILL.md`'s frontmatter, and the start of its body.
 * The name defaults to the skill's folder.
 */
export function parseSkill(
  text: string,
  folder: string,
): {name: string; description: string; preview: string} | {error: string} {
  const parsed = frontmatter(text);
  if (!parsed)
    return {
      error:
        "Doesn't start with a --- frontmatter block giving the skill's name and description.",
    };
  const {fields, body} = parsed;
  const description = fields.description?.replace(/\s+/g, ' ').trim();
  if (!description)
    return {
      error:
        'Its frontmatter has no description, which says when to use the skill.',
    };
  const lines = body.trim().split(/\r?\n/);
  let preview = lines.slice(0, PREVIEW_LINES).join('\n');
  const cut = lines.length > PREVIEW_LINES || preview.length > PREVIEW_CHARS;
  preview = preview.slice(0, PREVIEW_CHARS).trimEnd();

  return {
    name: fields.name?.trim() || folder,
    description,
    preview: cut ? `${preview}\n…` : preview,
  };
}

/**
 * The top-level `key: value` pairs of a YAML frontmatter block, and the text after it. Enough for skill
 * files: plain, quoted, multi-line and block (`>`, `|`) strings. Nested values come back as their raw text.
 */
export function frontmatter(
  text: string,
): {fields: Record<string, string>; body: string} | null {
  const match = /^\uFEFF?---\r?\n((?:[\s\S]*?\r?\n)?)---[ \t]*(?:\r?\n|$)/.exec(
    text,
  );

  if (!match) return null;
  const lines = match[1]!.split(/\r?\n/);
  const fields: Record<string, string> = {};

  for (let i = 0; i < lines.length; i++) {
    const field = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(lines[i]!);
    if (!field) continue;
    const more: string[] = [];

    while (
      i + 1 < lines.length &&
      (/^\s/.test(lines[i + 1]!) || lines[i + 1]!.trim() === '')
    ) {
      more.push(lines[++i]!.trim());
    }

    const value = field[2]!.trim();

    if (/^[>|][+-]?$/.test(value)) {
      fields[field[1]!] = more.join(value.startsWith('|') ? '\n' : ' ').trim();
    } else {
      fields[field[1]!] = unquote([value, ...more].join(' ').trim());
    }
  }

  return {fields, body: text.slice(match[0].length)};
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }

  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }

  return value;
}
