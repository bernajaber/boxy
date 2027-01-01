import type {ListeningPort} from '@n8n-werk/protocol/host-api/ports';

type PortCategory = 'dev' | 'app' | 'system';

export interface PortMeta {
  label: string;
  runtime: string;
  detail: string;
  category: PortCategory;
  isExposed: boolean;
}

export interface PortGroup {
  label: string;
  runtime: string;
  ports: ListeningPort[];
}

export function urlFor(port: ListeningPort): string {
  return `http://localhost:${port.port}`;
}

export function portKey(port: ListeningPort): string {
  return `${port.pid ?? 'none'}:${port.port}`;
}

/** The port's full info as JSON, for "Copy details". */
export function detailsJson(port: ListeningPort): string {
  return JSON.stringify(
    {
      port: port.port,
      protocol: port.protocol,
      address: port.bindAddress,
      pid: port.pid,
      process: port.processName,
      command: port.command,
    },
    null,
    2,
  );
}

function cleanBinary(raw: string): string {
  return (raw.split(/[\\/]+/).pop() ?? raw).replace(/\.exe$/i, '');
}

function isSystemPort(cmd: string, proc: string): boolean {
  return (
    cmd.startsWith('/System/') ||
    cmd.startsWith('/usr/libexec/') ||
    proc === 'rapportd' ||
    proc === 'ControlCenter'
  );
}

function describeScriptRun(
  bin: string,
  rest: string[],
  cmd: string,
  isExposed: boolean,
): PortMeta | null {
  const isPython = bin.toLowerCase().startsWith('python');

  if (isPython && rest[0] === '-m' && rest[1]) {
    return {
      label: rest[1],
      runtime: 'python',
      detail: rest.slice(2).join(' ') || cmd,
      category: 'dev',
      isExposed,
    };
  }

  const script = rest[0];
  if ((!isPython && bin !== 'node') || !script) return null;

  const normalized = script.replaceAll('\\', '/');
  const stripped = normalized
    .replace(
      /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)\/Projects\/[^/]+\//i,
      '',
    )
    .replace(
      /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)\//i,
      '~/',
    );

  const binMatch = stripped.match(/node_modules\/\.bin\/([^/]+)$/);
  let label = stripped;

  if (binMatch?.[1]) {
    label = binMatch[1];
  } else if (stripped.length > 32) {
    label = stripped.split('/').slice(-2).join('/');
  }

  const args = rest.slice(1).join(' ');

  return {
    label,
    runtime: isPython ? 'python' : 'node',
    detail: args ? `${stripped} ${args}` : stripped,
    category: 'dev',
    isExposed,
  };
}

/** Turns a raw OS process + command line into a concise label, runtime and secondary detail. */
export function describePort(port: ListeningPort): PortMeta {
  const proc = port.processName ?? (port.pid ? `PID ${port.pid}` : 'Unknown');
  const cmd = (port.command ?? '').trim();
  const isExposed = port.bindAddress === '*' || port.bindAddress === '0.0.0.0';
  const isSystem = isSystemPort(cmd, proc);

  const parts = cmd.split(/\s+/).filter(Boolean);
  const first = parts[0];

  if (!first) {
    return {
      label: proc,
      runtime: proc,
      detail: '',
      category: isSystem ? 'system' : 'app',
      isExposed,
    };
  }

  const bin = cleanBinary(first);
  const scriptMeta = describeScriptRun(bin, parts.slice(1), cmd, isExposed);
  if (scriptMeta) return scriptMeta;

  const appMatch = cmd.match(/\/Applications\/([^/]+)\.app/);

  if (appMatch?.[1]) {
    return {
      label: appMatch[1],
      runtime: 'app',
      detail: cmd.replace(/^\/Applications\//, ''),
      category: 'app',
      isExposed,
    };
  }

  if (!first.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(first)) {
    const isDevCmd =
      proc === 'node' ||
      cmd.startsWith('n8n') ||
      cmd.startsWith('vite') ||
      cmd.startsWith('next');

    return {
      label: cmd,
      runtime: proc,
      detail: port.pid !== null ? `PID ${port.pid}` : '',
      category: isDevCmd ? 'dev' : 'app',
      isExposed,
    };
  }

  const shortCmd =
    first
      .replaceAll('\\', '/')
      .replace(
        /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)\//i,
        '~/',
      )
      .replace(/^\/System\/Library\/CoreServices\//, 'macOS / ') +
    cmd.slice(first.length);

  return {
    label: proc,
    runtime: bin,
    detail: shortCmd,
    category: isSystem ? 'system' : 'app',
    isExposed,
  };
}

export function matchesPortQuery(port: ListeningPort, query: string): boolean {
  if (!query) return true;
  const hay =
    `${port.port} ${port.processName ?? ''} ${port.command ?? ''} ${port.pid ?? ''}`.toLowerCase();

  return hay.includes(query);
}

export function groupPortsByApp(ports: ListeningPort[]): PortGroup[] {
  const map = new Map<string, ListeningPort[]>();

  for (const p of ports) {
    const info = describePort(p);
    const list = map.get(info.label) ?? [];
    list.push(p);
    map.set(info.label, list);
  }

  return [...map.entries()].map(([label, list]) => {
    const first = list[0];

    return {
      label,
      runtime: first ? describePort(first).runtime : label,
      ports: [...list].sort((a, b) => a.port - b.port),
    };
  });
}
