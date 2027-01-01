import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {posix} from 'node:path';
import {promisify} from 'node:util';

import {type GitHost, gitTimeoutMs, withGitSlot} from '../git/git-host';
import {parseWslUncPath, toWslUncPath, wslLocaleGitArgs} from './wsl';

const execFileAsync = promisify(execFile);

export interface WslExecResult {
  stdout: string;
  stderr: string;
}

export type WslRunner = (
  distro: string,
  args: readonly string[],
  opts?: {
    timeout?: number;
    maxBuffer?: number;
    env?: Record<string, string>;
    input?: string | Buffer;
  },
) => Promise<WslExecResult>;

const defaultWslRunner: WslRunner = async (distro, args, opts = {}) => {
  const envPrefix =
    opts.env && Object.keys(opts.env).length > 0
      ? ['env', ...Object.entries(opts.env).map(([k, v]) => `${k}=${v}`)]
      : [];

  const fullArgs = ['-d', distro, '--exec', ...envPrefix, ...args];

  if (opts.input !== undefined) {
    return new Promise<WslExecResult>((resolve, reject) => {
      const child = spawn('wsl.exe', fullArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = opts.timeout
        ? setTimeout(() => {
            timedOut = true;
            child.kill();
          }, opts.timeout)
        : undefined;

      child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
      child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
      child.stdin.on('error', () => {});
      child.on('error', err => {
        if (timer) clearTimeout(timer);
        reject(err);
      });

      child.on('close', code => {
        if (timer) clearTimeout(timer);

        if (code === 0 && !timedOut) resolve({stdout, stderr});
        else {
          const err = new Error(
            stderr.trim() || `wsl(${distro}) exited with ${code ?? 'timeout'}`,
          ) as Error & {code?: number | null; stdout?: string; stderr?: string};

          err.code = code;
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        }
      });

      child.stdin.end(opts.input);
    });
  }

  const {stdout, stderr} = await execFileAsync('wsl.exe', fullArgs, {
    encoding: 'utf8',
    timeout: opts.timeout,
    maxBuffer: opts.maxBuffer ?? 20 * 1024 * 1024,
    windowsHide: true,
  });

  return {stdout, stderr};
};

/**
 * A `GitHost` that executes git and filesystem operations natively inside a WSL 2 distro via `wsl.exe`.
 * Keeps all git worktree metadata, file modes, and line endings inside Linux `ext4` with zero `\\wsl.localhost` overhead.
 */
const PATH_RETURNING_REV_PARSE = new Set([
  '--show-toplevel',
  '--git-common-dir',
  '--git-dir',
  '--git-path',
  '--show-superproject-working-tree',
]);

function isWorktreeListPorcelain(args: readonly string[]): boolean {
  const wt = args.indexOf('worktree');

  return wt >= 0 && args[wt + 1] === 'list' && args.includes('--porcelain');
}

function convertWorktreePorcelainToUnc(distro: string, out: string): string {
  return out.replace(
    /^worktree (\/.+)$/gm,
    (_m, p: string) => `worktree ${toWslUncPath(distro, p)}`,
  );
}

export function wslGitHost(
  distro: string,
  run: WslRunner = defaultWslRunner,
): GitHost {
  const toLinux = (p: string): string => parseWslUncPath(p)?.linuxPath ?? p;
  const mapArgs = (args: readonly string[]): string[] =>
    args.map(a => {
      const unc = parseWslUncPath(a);

      return unc && unc.distro.toLowerCase() === distro.toLowerCase()
        ? unc.linuxPath
        : a;
    });

  const maybeToUnc = (calledWithUnc: boolean, out: string): string => {
    if (!calledWithUnc) return out;

    return out
      .split('\n')
      .map(line => {
        const trimmed = line.replace(/\r$/, '');

        return trimmed.startsWith('/') ? toWslUncPath(distro, trimmed) : line;
      })
      .join('\n');
  };

  const isPathRevParse = (args: readonly string[]): boolean =>
    args.includes('rev-parse') &&
    args.some(a => PATH_RETURNING_REV_PARSE.has(a));

  const mapEnv = (env?: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {};

    for (const [k, v] of Object.entries(env ?? {})) {
      const unc = parseWslUncPath(v);
      out[k] =
        unc && unc.distro.toLowerCase() === distro.toLowerCase()
          ? unc.linuxPath
          : v;
    }

    return out;
  };

  const gitEnv = (
    args: readonly string[],
    env?: Record<string, string>,
  ): Record<string, string> | undefined => {
    const mapped = mapEnv(env);
    const base = args.includes('core.untrackedCache=true')
      ? mapped
      : {GIT_OPTIONAL_LOCKS: '0', ...mapped};

    return Object.keys(base).length > 0 ? base : undefined;
  };

  return {
    async git(cwd, args, env, options) {
      const unc = Boolean(parseWslUncPath(cwd));
      const deadline = options?.timeoutMs ?? gitTimeoutMs(args);
      const startedAt = Date.now();

      return withGitSlot(async () => {
        const remaining =
          deadline !== undefined
            ? Math.max(1, deadline - (Date.now() - startedAt))
            : undefined;

        const {stdout} = await run(
          distro,
          wslLocaleGitArgs(['-C', toLinux(cwd), ...mapArgs(args)]),
          {
            env: gitEnv(args, env),
            timeout: remaining,
            maxBuffer: 256 * 1024 * 1024,
          },
        );

        const trimmed = stdout.trim();

        if (unc && isWorktreeListPorcelain(args)) {
          return convertWorktreePorcelainToUnc(distro, trimmed);
        }

        return isPathRevParse(args) ? maybeToUnc(unc, trimmed) : trimmed;
      }, options?.timeoutMs);
    },

    async gitRaw(cwd, args, env, options) {
      const unc = Boolean(parseWslUncPath(cwd));
      const deadline = options?.timeoutMs ?? gitTimeoutMs(args);
      const startedAt = Date.now();

      return withGitSlot(async () => {
        try {
          const remaining =
            deadline !== undefined
              ? Math.max(1, deadline - (Date.now() - startedAt))
              : undefined;

          const {stdout} = await run(
            distro,
            wslLocaleGitArgs(['-C', toLinux(cwd), ...mapArgs(args)]),
            {
              env: gitEnv(args, env),
              timeout: remaining,
              maxBuffer: 20 * 1024 * 1024,
            },
          );

          if (unc && isWorktreeListPorcelain(args)) {
            return convertWorktreePorcelainToUnc(distro, stdout);
          }

          return isPathRevParse(args) && unc
            ? maybeToUnc(true, stdout)
            : stdout;
        } catch (err) {
          const e = err as {
            stderr?: string;
            stdout?: string;
            code?: number | string;
          };

          throw new Error(
            e.stderr?.trim() ||
              e.stdout?.trim() ||
              `wsl(${distro}) git ${args.slice(0, 2).join(' ')} failed (exit ${e.code ?? 'unknown'}).`,
          );
        }
      }, options?.timeoutMs);
    },

    async exists(abs) {
      try {
        await run(distro, ['test', '-e', toLinux(abs)]);

        return true;
      } catch {
        return false;
      }
    },

    async realpath(abs) {
      const unc = Boolean(parseWslUncPath(abs));

      try {
        const {stdout} = await run(distro, ['realpath', toLinux(abs)]);
        const resolved = stdout.trim();

        return resolved ? maybeToUnc(unc, resolved) : abs;
      } catch {
        return abs;
      }
    },

    async mkdir(abs) {
      await run(distro, ['mkdir', '-p', toLinux(abs)]);
    },

    async readFile(abs) {
      const {stdout} = await run(distro, ['cat', toLinux(abs)]);

      return stdout;
    },

    async size(abs) {
      try {
        const {stdout} = await run(distro, ['stat', '-c', '%s', toLinux(abs)]);
        const n = Number(stdout.trim());

        return Number.isFinite(n) ? n : undefined;
      } catch {
        return undefined;
      }
    },

    tempPath: () => posix.join('/tmp', `n8n-werk-${randomUUID()}`),

    async writeFile(abs, data) {
      await run(
        distro,
        [
          'sh',
          '-c',
          'mkdir -p "$(dirname "$1")" && cat > "$1"',
          '--',
          toLinux(abs),
        ],
        {input: data},
      );
    },

    async copyFile(from, to) {
      await run(distro, [
        'sh',
        '-c',
        'mkdir -p "$(dirname "$2")" && if [ ! -e "$2" ]; then cp -- "$1" "$2"; fi',
        '--',
        toLinux(from),
        toLinux(to),
      ]);
    },

    async remove(abs) {
      await run(distro, ['rm', '-rf', '--', toLinux(abs)]);
    },
  };
}

const cachedHosts = new Map<string, GitHost>();

/** Cached `GitHost` for a WSL 2 distro, shared by `localGit` when dispatching `\\\\wsl.localhost\\...` paths. */
export function getWslGitHost(distro: string): GitHost {
  const key = distro.toLowerCase();
  let host = cachedHosts.get(key);

  if (!host) {
    host = wslGitHost(distro);
    cachedHosts.set(key, host);
  }

  return host;
}
