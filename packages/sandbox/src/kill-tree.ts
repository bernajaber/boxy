import {type ChildProcess, spawn} from 'node:child_process';

/**
 * Signals `child`, spawned as the leader of its own process group, and everything it started. It may have ended
 * already: what it left running is still in its group, unless it moved to its own. No new process gets the id of a
 * group that has members.
 */
export function killTree(
  child: ChildProcess,
  signal: NodeJS.Signals = 'SIGKILL',
): void {
  const ended = child.exitCode !== null || child.signalCode !== null;

  if (process.platform === 'win32') {
    // There are no groups to go by, and the id of a process that ended may be another's by now.
    if (ended || !child.pid) return;
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
      .on('error', () => child.kill(signal))
      .unref();

    return;
  }

  const signalGroup = () => {
    try {
      if (child.pid) process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };

  // A concurrent fork can miss the group signal and keep the output pipes
  // open. Sweep once more when the shell can no longer spawn children.
  if (signal === 'SIGKILL' && !ended) child.once('exit', signalGroup);
  signalGroup();
}
