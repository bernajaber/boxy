import type {SettingsTabId} from './shown-tabs';

export interface SettingsEntryAvailability {
  /** Only available in the local desktop app (hidden on web). */
  desktopOnly?: true;
  /** Only available on a specific OS platform (e.g. 'darwin'). */
  platform?: 'darwin';
  /** Only available when signed in to a cloud account (or on web). */
  requiresSignedIn?: true;
}

export interface SettingsSearchContext {
  allowedTabs?: ReadonlySet<SettingsTabId>;
  isDesktop?: boolean;
  platform?: string;
  signedIn?: boolean;
}

export interface SettingsIndexEntry {
  /** Stable identifier for this setting or section. */
  id: string;
  /** Which Settings tab it lives in. */
  tab: SettingsTabId;
  /** Section title as rendered on the tab (matches `data-settings-section`). */
  section: string;
  /** Setting row title as rendered on the tab (matches `data-settings-row` when present). */
  title: string;
  /** Short plain-English description shown under the title. */
  description: string;
  /** Everyday synonyms, alternative phrasings, and control option labels. */
  keywords: readonly string[];
  /** Runtime/platform availability rules matching the rendered control. */
  availability?: SettingsEntryAvailability;
}

export interface SettingsSearchResult {
  entry: SettingsIndexEntry;
  tabLabel: string;
  score: number;
  /** When matched primarily via a synonym/keyword rather than title or description. */
  matchedSynonym: string | null;
}

/**
 * Curated catalog of settings across every Settings tab. Each entry maps a
 * user-facing setting to its tab, section, and everyday synonyms so queries
 * like "yolo", "mute", "dark mode", or "caffeine" land on the right control.
 */
export const SETTINGS_INDEX: readonly SettingsIndexEntry[] = [
  // ── Editor ────────────────────────────────────────────────────────────────
  {
    id: 'editor-theme',
    tab: 'editor',
    section: 'Appearance',
    title: 'Theme',
    description:
      "The app's colours and surfaces, plus custom themes in ~/.boxy/themes.",
    keywords: [
      'color',
      'colour',
      'palette',
      'skin',
      'style',
      'custom theme',
      'css',
    ],
  },
  {
    id: 'editor-icon-theme',
    tab: 'editor',
    section: 'Appearance',
    title: 'File icon theme',
    description: 'Icons for files and folders in the explorer and quick open.',
    keywords: ['icons', 'file icons', 'folder icons', 'explorer', 'icon pack'],
  },
  {
    id: 'editor-mode',
    tab: 'editor',
    section: 'Appearance',
    title: 'Mode',
    description: 'Light or dark. System follows your device settings.',
    keywords: [
      'dark mode',
      'light mode',
      'system theme',
      'night',
      'appearance',
      'color scheme',
    ],
  },
  {
    id: 'editor-rail',
    tab: 'editor',
    section: 'Sidebar',
    title: 'Workspace rail',
    description:
      'Show icons only or icons and names in the leftmost workspace rail.',
    keywords: ['left rail', 'labels', 'icons only', 'rail names', 'navigation'],
  },
  {
    id: 'editor-scratchpad',
    tab: 'editor',
    section: 'Sidebar',
    title: 'Show Scratchpad in rail',
    description:
      'Pin the Scratchpad icon in the left rail for quick access to shared notes.',
    keywords: ['notes', 'pad', 'pin', 'rail icon', 'shared state'],
  },
  {
    id: 'editor-send-key',
    tab: 'editor',
    section: 'Composer',
    title: 'Send message',
    description: 'Choose Enter or Cmd+Enter / Ctrl+Enter to send a message.',
    keywords: [
      'enter',
      'cmd enter',
      'ctrl enter',
      'submit',
      'newline',
      'shift enter',
      'chat input',
    ],
  },
  {
    id: 'editor-vim',
    tab: 'editor',
    section: 'Keyboard',
    title: 'Vim-style navigation',
    description: 'Navigate threads and panes with hjkl and modal keybindings.',
    keywords: [
      'vim',
      'vi',
      'hjkl',
      'modal',
      'keymap',
      'custom keymap',
      'neovim',
    ],
  },
  {
    id: 'editor-links',
    tab: 'editor',
    section: 'Transcript',
    title: 'Open web links in',
    availability: {desktopOnly: true},
    description:
      'Open clicked links in your system browser, a new tab, or side by side.',
    keywords: [
      'url',
      'browser',
      'external link',
      'in-app browser',
      'split pane',
    ],
  },
  {
    id: 'editor-chime',
    tab: 'editor',
    section: 'Notifications',
    title: 'Play sound when a turn finishes',
    description:
      'Play a chime when the agent finishes a turn in the background.',
    keywords: [
      'sound',
      'audio',
      'chime',
      'ding',
      'bell',
      'mute',
      'alert',
      'silent',
    ],
  },
  {
    id: 'editor-telemetry',
    tab: 'editor',
    section: 'Privacy',
    title: 'Share anonymous usage & crash reports',
    description: 'Send anonymous telemetry and crash diagnostics to n8n.',
    keywords: [
      'telemetry',
      'analytics',
      'crash reports',
      'opt out',
      'tracking',
      'diagnostics',
    ],
  },

  // ── Accessibility ─────────────────────────────────────────────────────────
  {
    id: 'a11y-motion',
    tab: 'accessibility',
    section: 'Motion and activity',
    title: 'Reduce motion',
    description:
      'Tone down transitions and animations across the app. Follows your system preference by default.',
    keywords: [
      'animations',
      'reduced motion',
      'transitions',
      'vestibular',
      'static',
    ],
  },
  {
    id: 'a11y-spinner',
    tab: 'accessibility',
    section: 'Motion and activity',
    title: 'Spinner words',
    description:
      'Choose plain status words or playful phrases while the agent is working.',
    keywords: [
      'working',
      'thinking',
      'status words',
      'loading text',
      'playful',
    ],
  },
  {
    id: 'a11y-contrast',
    tab: 'accessibility',
    section: 'Display',
    title: 'Increase contrast',
    description:
      'Stronger borders, clearer labels, and crisper focus rings for legibility.',
    keywords: [
      'high contrast',
      'increased contrast',
      'borders',
      'focus ring',
      'visibility',
      'legibility',
    ],
  },
  {
    id: 'a11y-line-counts',
    tab: 'accessibility',
    section: 'Display',
    title: 'Show line counts',
    description: 'Display added and removed line counts alongside diff bars.',
    keywords: ['diff', 'numbers', 'additions', 'deletions', 'git diff'],
  },
  {
    id: 'a11y-announce',
    tab: 'accessibility',
    section: 'Screen readers',
    title: 'Announce progress',
    description:
      'Read turn progress and completion updates aloud for VoiceOver and NVDA.',
    keywords: ['voiceover', 'nvda', 'jaws', 'aria', 'live region', 'a11y'],
  },
  {
    id: 'a11y-terminal-editor',
    tab: 'accessibility',
    section: 'Screen readers',
    title: 'Terminal and code editor support',
    description:
      'Turn on screen reader mode inside embedded terminals and the Monaco code editor.',
    keywords: ['monaco', 'xterm', 'voiceover', 'nvda', 'screen reader'],
  },

  // ── Terminal ──────────────────────────────────────────────────────────────
  {
    id: 'term-sync',
    tab: 'terminal',
    section: 'Appearance',
    title: 'Sync with terminal',
    description:
      'Inherit colors, font, cursor, and behavior from your local terminal (Ghostty, iTerm2, Kitty, Alacritty, WezTerm, VS Code, or Warp).',
    keywords: [
      'ghostty',
      'iterm',
      'iterm2',
      'kitty',
      'alacritty',
      'wezterm',
      'warp',
      'vscode',
      'import',
    ],
  },
  {
    id: 'term-theme',
    tab: 'terminal',
    section: 'Appearance',
    title: 'Terminal theme',
    description:
      'Palette used for terminal background, foreground, and ANSI colors.',
    keywords: [
      'terminal theme',
      'color scheme',
      'ansi',
      'palette',
      'dracula',
      'solarized',
      'tokyo night',
    ],
  },
  {
    id: 'term-light-theme',
    tab: 'terminal',
    section: 'Appearance',
    title: 'Separate light theme',
    description: 'Override the terminal palette when Boxy is in light mode.',
    keywords: ['light mode', 'terminal light', 'palette', 'color scheme'],
  },
  {
    id: 'term-font-family',
    tab: 'terminal',
    section: 'Appearance',
    title: 'Font family',
    description: 'Any monospace font installed on this computer.',
    keywords: [
      'monospace',
      'typeface',
      'nerd font',
      'jetbrains mono',
      'fira code',
      'meslo',
      'menlo',
    ],
  },
  {
    id: 'term-font-size',
    tab: 'terminal',
    section: 'Appearance',
    title: 'Font size & spacing',
    description: 'Text size and row height in terminal tabs.',
    keywords: ['px', 'line height', 'bigger text', 'smaller text', 'zoom'],
  },
  {
    id: 'term-ligatures',
    tab: 'terminal',
    section: 'Appearance',
    title: 'Font ligatures',
    description:
      'Combine sequences like => and !== when your font supports them.',
    keywords: ['arrows', 'fira', 'programming ligatures'],
  },
  {
    id: 'term-cursor',
    tab: 'terminal',
    section: 'Appearance',
    title: 'Cursor',
    description:
      'Cursor style (block, bar, or underline) and blink in active tabs.',
    keywords: ['caret', 'block', 'bar', 'underline', 'blinking'],
  },
  {
    id: 'term-executable',
    tab: 'terminal',
    section: 'Shell',
    title: 'Executable',
    availability: {desktopOnly: true},
    description:
      'Path to the shell binary (zsh, bash, fish, PowerShell, or custom).',
    keywords: ['zsh', 'bash', 'fish', 'powershell', 'shell path', 'binary'],
  },
  {
    id: 'term-arguments',
    tab: 'terminal',
    section: 'Shell',
    title: 'Arguments',
    availability: {desktopOnly: true},
    description: 'Extra arguments passed when starting a new shell session.',
    keywords: ['flags', 'login shell', 'shell args'],
  },
  {
    id: 'term-startup',
    tab: 'terminal',
    section: 'Shell',
    title: 'Startup command',
    availability: {desktopOnly: true},
    description: 'Command run automatically whenever a new terminal tab opens.',
    keywords: ['init', 'profile', 'rc', 'autorun'],
  },
  {
    id: 'term-cli',
    tab: 'terminal',
    section: 'Shell',
    title: 'Werk CLI',
    availability: {desktopOnly: true},
    description: 'Install or manage the werk command-line tool in your PATH.',
    keywords: ['cli', 'path', 'command line', 'shell command'],
  },
  {
    id: 'term-option-meta',
    tab: 'terminal',
    section: 'Behavior',
    title: 'Option key as Meta',
    description: 'Treat the macOS Option key as Meta/Alt in terminal sessions.',
    keywords: ['alt', 'macos', 'option key', 'meta key'],
  },
  {
    id: 'term-copy-selection',
    tab: 'terminal',
    section: 'Behavior',
    title: 'Copy on selection',
    description:
      'Automatically copy highlighted terminal text to the clipboard.',
    keywords: ['clipboard', 'select to copy', 'mouse'],
  },
  {
    id: 'term-paste-right-click',
    tab: 'terminal',
    section: 'Behavior',
    title: 'Paste on right-click',
    description:
      'Paste clipboard contents when right-clicking inside a terminal.',
    keywords: ['clipboard', 'right click', 'mouse', 'putty'],
  },
  {
    id: 'term-scrollback',
    tab: 'terminal',
    section: 'Behavior',
    title: 'Scrollback',
    description: 'Number of output lines kept in terminal history.',
    keywords: ['buffer', 'history', 'lines', 'scroll'],
  },
  {
    id: 'term-keybindings',
    tab: 'terminal',
    section: 'Key bindings',
    title: 'Key source',
    description: 'Choose default, inherited, or custom terminal key bindings.',
    keywords: ['shortcuts', 'hotkeys', 'ctrl c', 'cmd k', 'custom keybindings'],
  },

  // ── Shortcuts ─────────────────────────────────────────────────────────────
  {
    id: 'shortcuts-all',
    tab: 'shortcuts',
    section: 'Keyboard shortcuts',
    title: 'Keyboard shortcuts',
    description:
      'Browse and filter every shortcut for navigation, tabs, panes, chat, terminal, and files.',
    keywords: [
      'hotkeys',
      'keybindings',
      'cmd k',
      'command palette',
      'split pane',
      'new thread',
      'cheatsheet',
    ],
  },

  // ── Models ────────────────────────────────────────────────────────────────
  {
    id: 'models-favorites',
    tab: 'models',
    section: 'Favorite models',
    title: 'Favorite models',
    description:
      'Pin models you reach for often to the top of the composer picker.',
    keywords: ['pinned', 'starred', 'composer picker', 'quick models'],
  },
  {
    id: 'models-providers',
    tab: 'models',
    section: 'Connected',
    title: 'Connected providers & API keys',
    description:
      'Connect Anthropic, OpenAI, Google Gemini, OpenRouter, Ollama, Bedrock, or custom providers.',
    keywords: [
      'api key',
      'anthropic',
      'claude',
      'openai',
      'gpt',
      'gemini',
      'ollama',
      'openrouter',
      'bedrock',
      'credentials',
      'oauth',
    ],
  },
  {
    id: 'models-small',
    tab: 'models',
    section: 'Default models',
    title: 'Small model',
    description:
      'Quick background jobs, such as naming new threads, with minimal reasoning.',
    keywords: ['fast model', 'title model', 'cheap model', 'background'],
  },
  {
    id: 'models-subagent',
    tab: 'models',
    section: 'Default models',
    title: 'Subagent model',
    description:
      'Default model and reasoning effort used when spawning subagents.',
    keywords: ['subagent', 'worker', 'delegation', 'effort'],
  },
  {
    id: 'models-memory',
    tab: 'models',
    section: 'Default models',
    title: 'Memory model',
    description: 'Condenses long threads into observations in the background.',
    keywords: ['compaction', 'observations', 'long-term memory', 'summarize'],
  },
  {
    id: 'models-decision',
    tab: 'models',
    section: 'Default models',
    title: 'Decision model',
    description: 'Model used for lightweight routing and decision checks.',
    keywords: ['routing', 'classifier', 'decision'],
  },

  // ── Agent ─────────────────────────────────────────────────────────────────
  {
    id: 'agent-policy',
    tab: 'agent',
    section: 'Permissions',
    title: 'Approval policy',
    description:
      'Choose read-only, ask before acting, auto-approve safe actions, or full access (YOLO).',
    keywords: [
      'yolo',
      'auto approve',
      'read only',
      'full access',
      'ask',
      'safety',
      'permissions',
      'trust',
    ],
  },
  {
    id: 'agent-sandbox',
    tab: 'agent',
    section: 'Permissions',
    title: 'Sandbox commands',
    description:
      'Isolate shell commands with macOS Seatbelt or Linux bubblewrap.',
    keywords: [
      'seatbelt',
      'bubblewrap',
      'bwrap',
      'isolation',
      'security',
      'shell sandbox',
    ],
  },
  {
    id: 'agent-network',
    tab: 'agent',
    section: 'Permissions',
    title: 'Network for commands',
    description:
      'Allow full internet, git-only, or offline mode for agent commands.',
    keywords: ['internet', 'offline', 'network', 'git only', 'firewall'],
  },
  {
    id: 'agent-fda',
    tab: 'agent',
    section: 'Permissions',
    title: 'Full Disk Access',
    availability: {desktopOnly: true, platform: 'darwin'},
    description:
      'Grant macOS Full Disk Access so commands can read protected folders.',
    keywords: ['macos', 'privacy', 'disk', 'permissions', 'fda'],
  },
  {
    id: 'agent-worktrees',
    tab: 'agent',
    section: 'Worktrees and threads',
    title: 'Start new threads in',
    description:
      'Default to the current checkout, a new git worktree, or a cloud sandbox.',
    keywords: ['worktree', 'branch', 'git', 'checkout', 'isolated'],
  },
  {
    id: 'agent-autopull',
    tab: 'agent',
    section: 'Worktrees and threads',
    title: 'Auto-pull default branch',
    description:
      'Fetch and fast-forward the default branch before creating a worktree.',
    keywords: ['git pull', 'fetch', 'main', 'sync'],
  },
  {
    id: 'agent-worktree-confirm',
    tab: 'agent',
    section: 'Worktrees and threads',
    title: 'Create worktrees without asking',
    description:
      'Let the agent move a thread into a new git worktree without a card.',
    keywords: ['worktree', 'auto', 'confirm', 'prompt'],
  },
  {
    id: 'agent-threads-confirm',
    tab: 'agent',
    section: 'Worktrees and threads',
    title: 'Start threads without asking',
    description: 'Let the agent spawn parallel threads without asking first.',
    keywords: ['parallel threads', 'spawn', 'auto', 'confirm'],
  },
  {
    id: 'agent-snapshots',
    tab: 'agent',
    section: 'Worktrees and threads',
    title: 'Push thread snapshots',
    description: 'Keep backup snapshots of thread work pushed to git.',
    keywords: ['backup', 'snapshot', 'git push'],
  },
  {
    id: 'agent-copy-worktree',
    tab: 'agent',
    section: 'Worktrees and threads',
    title: 'Copy into new worktrees',
    description:
      'Untracked files like .env.local to copy into newly created worktrees.',
    keywords: ['env', 'dotenv', 'untracked', 'files', 'worktree copy'],
  },
  {
    id: 'agent-archive',
    tab: 'agent',
    section: 'Worktrees and threads',
    title: 'Archive window',
    description:
      'How long inactive threads stay in the sidebar before auto-archiving.',
    keywords: ['auto archive', 'cleanup', 'old threads', 'retention'],
  },
  {
    id: 'agent-coauthor',
    tab: 'agent',
    section: 'Git',
    title: 'Commit attribution',
    description: 'Add a Co-Authored-By trailer to commits made by the agent.',
    keywords: ['co-authored-by', 'git commit', 'trailer', 'signature'],
  },
  {
    id: 'agent-steer',
    tab: 'agent',
    section: 'Turns',
    title: 'Message while the agent is working',
    description:
      'Choose whether messages sent mid-turn steer immediately or queue until done.',
    keywords: ['steer', 'queue', 'interrupt', 'mid-turn', 'follow up'],
  },
  {
    id: 'agent-suggestions',
    tab: 'agent',
    section: 'Turns',
    title: 'Suggested prompts',
    description: 'Show suggested follow-up replies at the end of a turn.',
    keywords: ['follow ups', 'chips', 'next message', 'autocomplete'],
  },
  {
    id: 'agent-steps',
    tab: 'agent',
    section: 'Turns',
    title: 'Steps per turn',
    description: 'Maximum tool calls the agent can make in a single turn.',
    keywords: ['max steps', 'limit', 'budget', 'tool calls'],
  },
  {
    id: 'agent-images',
    tab: 'agent',
    section: 'Turns',
    title: 'Images per request',
    description:
      'Maximum screenshots or images sent to the model in one request.',
    keywords: ['screenshots', 'attachments', 'vision', 'limit'],
  },
  {
    id: 'agent-awake',
    tab: 'agent',
    section: 'Turns',
    title: 'Keep this computer awake',
    availability: {desktopOnly: true},
    description: 'Prevent sleep while the agent is actively working on a turn.',
    keywords: [
      'sleep',
      'caffeinate',
      'caffeine',
      'idle',
      'battery',
      'lid',
      'power',
      'awake',
    ],
  },
  {
    id: 'agent-subagents',
    tab: 'agent',
    section: 'Subagents',
    title: 'Subagent limits',
    description:
      'Configure subagent access, step limits, time limit, and concurrency.',
    keywords: [
      'parallel',
      'concurrency',
      'timeout',
      'running at once',
      'worker',
    ],
  },
  {
    id: 'agent-bot-teams',
    tab: 'agent',
    section: 'Bot teams',
    title: 'Maximum team depth',
    description: 'How many levels deep bots can delegate tasks to other bots.',
    keywords: ['bots', 'delegation', 'hierarchy', 'team'],
  },
  {
    id: 'agent-saved-rules',
    tab: 'agent',
    section: 'Saved answers',
    title: 'Saved answers',
    description:
      'Manage remembered always-allow and always-deny tool approval rules.',
    keywords: [
      'always allow',
      'allowlist',
      'denylist',
      'approved commands',
      'rules',
    ],
  },

  // ── MCP ───────────────────────────────────────────────────────────────────
  {
    id: 'mcp-servers',
    tab: 'mcp',
    section: 'Connections',
    title: 'MCP connections & secrets',
    description:
      'Connect Linear, Notion, Slack, GitHub, PostHog, and custom MCP tool servers.',
    keywords: [
      'integrations',
      'connectors',
      'tools',
      'linear',
      'slack',
      'notion',
      'github',
      'oauth',
      'secrets',
      'plugins',
    ],
  },

  // ── Skills ────────────────────────────────────────────────────────────────
  {
    id: 'skills-list',
    tab: 'skills',
    section: 'Detected',
    title: 'Installed & learned skills',
    description:
      'View workspace skills, sync skill sources, and manage learned procedures.',
    keywords: ['workflows', 'playbooks', 'procedures', 'sync', 'skill.md'],
  },

  // ── Mods ──────────────────────────────────────────────────────────────────
  {
    id: 'mods-list',
    tab: 'mods',
    section: 'Installed',
    title: 'Custom mods & UI extensions',
    description:
      'Enable, reload, or create custom sidebar panels, rail pages, and automations.',
    keywords: [
      'extensions',
      'plugins',
      'sidebar panel',
      'custom ui',
      'automations',
    ],
  },

  // ── Account & Cloud ───────────────────────────────────────────────────────
  {
    id: 'cloud-account',
    tab: 'cloud',
    section: 'Account',
    title: 'Account & Cloud sync',
    description:
      'Sign in with Google to sync threads, settings, and bots and unlock cloud sandboxes.',
    keywords: ['sign in', 'login', 'google', 'account', 'logout', 'sync'],
  },
  {
    id: 'cloud-placement',
    tab: 'cloud',
    section: 'Cloud sandboxes',
    title: 'New threads run in',
    description:
      'Choose whether new threads run on this computer or in a cloud sandbox by default.',
    keywords: ['cloud sandbox', 'placement', 'remote', 'local', 'default'],
    availability: {desktopOnly: true, requiresSignedIn: true},
  },
  {
    id: 'cloud-machine-size',
    tab: 'cloud',
    section: 'Cloud sandboxes',
    title: 'Machine size',
    description: 'Applied to new cloud sandboxes.',
    keywords: ['cloud sandbox', 'cpu', 'ram', 'memory', 'compute', 'remote'],
    availability: {requiresSignedIn: true},
  },
  {
    id: 'cloud-github-token',
    tab: 'cloud',
    section: 'Git',
    title: 'GitHub token',
    description:
      'Paste a personal access token or sync from your local gh CLI for cloud sandboxes.',
    keywords: ['github', 'pat', 'git', 'gh cli', 'clone', 'push', 'token'],
    availability: {requiresSignedIn: true},
  },

  // ── Updates ───────────────────────────────────────────────────────────────
  {
    id: 'updates-check',
    tab: 'updates',
    section: 'This version',
    title: 'Check for updates',
    description:
      'See your current app version, install updates, and read recent release notes.',
    keywords: [
      'version',
      'changelog',
      'release notes',
      'upgrade',
      'download',
      'auto update',
    ],
  },

  // ── Feature flags ─────────────────────────────────────────────────────────
  {
    id: 'flags-experimental',
    tab: 'flags',
    section: 'Experimental',
    title: 'Experimental feature flags',
    description:
      'Toggle Board, Tasks, Voice control, Mods, and Projects preview features.',
    keywords: [
      'beta',
      'labs',
      'preview',
      'board',
      'tasks',
      'voice control',
      'mods',
      'projects',
      'toggle',
    ],
  },

  // ── Advanced ──────────────────────────────────────────────────────────────
  {
    id: 'advanced-import',
    tab: 'advanced',
    section: 'Import',
    title: 'Import from other tools',
    description:
      'Bring providers, MCP servers, and skills from Claude Code, Codex, or Cursor.',
    keywords: ['migrate', 'claude code', 'codex', 'cursor', 'transfer'],
  },
  {
    id: 'advanced-reset',
    tab: 'advanced',
    section: 'Reset',
    title: 'Reset to factory settings',
    description:
      'Erase local settings, credentials, and app data to start fresh.',
    keywords: [
      'factory reset',
      'wipe',
      'clear data',
      'erase',
      'start over',
      'danger',
    ],
  },
];

const TAB_LABELS: Record<SettingsTabId, string> = {
  editor: 'Editor',
  accessibility: 'Accessibility',
  terminal: 'Terminal',
  shortcuts: 'Shortcuts',
  models: 'Models',
  agent: 'Agent',
  mcp: 'MCP',
  skills: 'Skills',
  mods: 'Mods',
  cloud: 'Account & Cloud',
  updates: 'Updates',
  flags: 'Feature flags',
  advanced: 'Advanced',
};

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9+#._/-]+/g, ' ')
    .trim();
}

/** Bounded Levenshtein distance (returns maxDist + 1 if exceeded). */
function editDistance(a: string, b: string, maxDist: number): number {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  const prev = Array.from({length: b.length + 1}, (_, j) => j);
  const curr = Array.from({length: b.length + 1}, () => 0);

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    let rowMin = i;

    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(
        (prev[j] ?? maxDist + 1) + 1,
        (curr[j - 1] ?? maxDist + 1) + 1,
        (prev[j - 1] ?? maxDist + 1) + cost,
      );

      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }

    if (rowMin > maxDist) return maxDist + 1;

    for (let j = 0; j <= b.length; j++) {
      prev[j] = curr[j] ?? maxDist + 1;
    }
  }

  return prev[b.length] ?? maxDist + 1;
}

/** Score a single query token against a field string. */
function scoreTokenInText(
  token: string,
  text: string,
  allowFuzzy = true,
): number {
  if (!text) return 0;
  const norm = normalize(text);
  if (!norm) return 0;
  if (norm === token) return 100;

  const words = norm.split(/\s+/);

  for (const w of words) {
    if (w === token) return 90;
    if (w.startsWith(token)) return 75;
  }

  if (norm.includes(token)) return 55;

  // Typo tolerance for tokens >= 5 chars against meaningful words (>= 5 chars)
  if (allowFuzzy && token.length >= 5) {
    const maxDist = token.length >= 8 ? 2 : 1;

    for (const w of words) {
      if (w.length < 5) continue;
      const dist = editDistance(token, w, maxDist);
      if (dist <= maxDist) return dist === 1 ? 45 : 30;
    }
  }

  return 0;
}

function isEntryAvailable(
  entry: SettingsIndexEntry,
  ctx?: SettingsSearchContext,
): boolean {
  if (!ctx) return true;
  if (ctx.allowedTabs && !ctx.allowedTabs.has(entry.tab)) return false;

  const avail = entry.availability;
  if (!avail) return true;
  if (avail.desktopOnly && ctx.isDesktop === false) return false;

  if (avail.platform && ctx.platform && ctx.platform !== avail.platform) {
    return false;
  }

  if (avail.requiresSignedIn && ctx.signedIn === false) return false;

  return true;
}

/**
 * Search the Settings catalog. Every query token must match somewhere in the
 * entry's title, keywords, section, tab label, or description. Results are
 * filtered by tab visibility and per-entry platform/runtime availability.
 */
export function searchSettings(
  rawQuery: string,
  context?: ReadonlySet<SettingsTabId> | SettingsSearchContext,
): SettingsSearchResult[] {
  const ctx: SettingsSearchContext | undefined =
    context && 'has' in context ? {allowedTabs: context} : context;

  const normQuery = normalize(rawQuery);
  if (!normQuery) return [];
  const tokens = normQuery.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const results: SettingsSearchResult[] = [];

  for (const entry of SETTINGS_INDEX) {
    if (!isEntryAvailable(entry, ctx)) continue;

    const tabLabel = TAB_LABELS[entry.tab] ?? entry.tab;
    let totalScore = 0;
    let matchedAll = true;
    let bestSynonym: string | null = null;
    let bestSynonymScore = 0;
    let matchedTitleOrDesc = false;

    // Bonus for full-phrase match in title or keywords
    const normTitle = normalize(entry.title);
    if (normTitle === normQuery) totalScore += 220;
    else if (normTitle.startsWith(normQuery)) totalScore += 140;
    else if (normTitle.includes(normQuery)) totalScore += 90;

    for (const kw of entry.keywords) {
      const nkw = normalize(kw);

      if (nkw === normQuery) {
        totalScore += 160;

        if (160 > bestSynonymScore) {
          bestSynonymScore = 160;
          bestSynonym = kw;
        }
      } else if (nkw.includes(normQuery) && normQuery.length >= 3) {
        totalScore += 80;

        if (80 > bestSynonymScore) {
          bestSynonymScore = 80;
          bestSynonym = kw;
        }
      }
    }

    for (const token of tokens) {
      const titleScore = scoreTokenInText(token, entry.title) * 3.0;
      const sectionScore = scoreTokenInText(token, entry.section) * 1.6;
      const tabScore = scoreTokenInText(token, tabLabel) * 1.4;
      const descScore = scoreTokenInText(token, entry.description, false) * 1.1;

      let kwBest = 0;
      let kwHit: string | null = null;

      for (const kw of entry.keywords) {
        const s = scoreTokenInText(token, kw) * 2.2;

        if (s > kwBest) {
          kwBest = s;
          kwHit = kw;
        }
      }

      const best = Math.max(
        titleScore,
        kwBest,
        sectionScore,
        tabScore,
        descScore,
      );

      if (best === 0) {
        matchedAll = false;
        break;
      }

      if (titleScore > 0 || descScore > 0) {
        matchedTitleOrDesc = true;
      } else if (kwHit && kwBest > bestSynonymScore) {
        bestSynonymScore = kwBest;
        bestSynonym = kwHit;
      }

      totalScore += best;
    }

    if (matchedAll) {
      results.push({
        entry,
        tabLabel,
        score: totalScore,
        matchedSynonym: matchedTitleOrDesc ? null : bestSynonym,
      });
    }
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;

    return a.entry.title.localeCompare(b.entry.title);
  });

  return results;
}

/** Count how many search results fall in each tab. */
export function tabMatchCounts(
  results: readonly SettingsSearchResult[],
): Map<SettingsTabId, number> {
  const counts = new Map<SettingsTabId, number>();

  for (const r of results) {
    counts.set(r.entry.tab, (counts.get(r.entry.tab) ?? 0) + 1);
  }

  return counts;
}
