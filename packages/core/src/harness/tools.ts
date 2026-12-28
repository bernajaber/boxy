import {
  type AgentToolsOptions,
  agentTools,
} from '../control/capabilities/agents/agents.ts';
import {
  mergeProviders,
  type ToolProvider,
} from '../control/capabilities/providers.ts';
import {
  type LearnedSkillsOptions,
  skillsForSession,
} from '../control/capabilities/skills/skill-tools.ts';
import type {ToolNamespace} from '../control/capabilities/tools/tool-catalog.ts';
import {type SubagentLimits, subagentLimits} from './defaults.ts';
import {scriptModeProvider} from './script-mode.ts';

type SkillArgs = Parameters<typeof skillsForSession>;

export interface HarnessToolsOptions {
  /** Subagents: the model they run on and where they save their progress. Leave out for none. */
  subagents?: Omit<
    AgentToolsOptions,
    'maxSteps' | 'timeoutMs' | 'maxConcurrent' | 'services'
  > & {limits: SubagentLimits};
  /** Skills: the project's folders and the other places skills are kept. */
  skills: {
    projectDirs: readonly string[];
    home?: SkillArgs[1];
    appDir?: string;
    learned?: LearnedSkillsOptions;
    sandbox?: SkillArgs[4];
    callbacks?: SkillArgs[5];
    remote?: SkillArgs[6];
    extraSkills?: SkillArgs[7];
    extraGlobalRoots?: SkillArgs[8];
    excludeAppSkills?: SkillArgs[9];
    autoApproveRemote?: SkillArgs[10];
  };
  /** Connected services: their tools (an MCP provider), and the namespaces subagents and scripts may call. */
  services?: {
    provider: ToolProvider;
    namespaces: readonly ToolNamespace[];
    live?: () => readonly ToolNamespace[];
  };
  /** Extra catalog namespaces reachable from the parent session's `run_script` (not given to subagents), e.g. `werk`. */
  scriptNamespaces?: readonly ToolNamespace[];
}

/**
 * The tools every Boxy agent gets, whichever app runs it: subagents (with the harness's limits), skills, the
 * connected services, and script mode. Apps add their own (asking the user, pages, the browser, settings) after these.
 */
export async function harnessTools(
  opts: HarnessToolsOptions,
): Promise<ToolProvider> {
  const {skills: s, services, subagents} = opts;
  const skills = await skillsForSession(
    s.projectDirs,
    s.home,
    s.appDir,
    s.learned,
    s.sandbox,
    s.callbacks,
    s.remote,
    s.extraSkills,
    s.extraGlobalRoots,
    s.excludeAppSkills,
    s.autoApproveRemote,
  );

  const namespaces = services?.namespaces ?? [];
  const live = services?.live;
  const extraScript = opts.scriptNamespaces ?? [];
  const scriptNamespaces = extraScript.length
    ? [...namespaces, ...extraScript]
    : namespaces;

  const scriptLive = live
    ? () => (extraScript.length ? [...live(), ...extraScript] : live())
    : undefined;

  return mergeProviders(
    ...(subagents
      ? [
          agentTools({
            ...subagents,
            // The services this thread has (including any that connect mid-turn).
            services: live ?? namespaces,
            ...subagentLimits(subagents.limits),
          }),
        ]
      : []),
    skills,
    ...(services ? [services.provider] : []),
    scriptModeProvider({
      namespaces: scriptNamespaces,
      ...(scriptLive && {liveNamespaces: scriptLive}),
    }),
  );
}
