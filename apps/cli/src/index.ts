import {main} from './main.ts';

// The app's launcher (apps/desktop/resources/bin/boxy) runs `boxy` with the app's binary as Node. Shells and tools
// started from here mustn't inherit that, or every Electron app they open (VS Code, the app itself) starts as Node.
delete process.env.ELECTRON_RUN_AS_NODE;

// Host diagnostics (including memory observations) must not interleave with CLI output.
console.info = console.error;
console.log = console.error;

// A stray error in the background, such as a web page that Playwright loses track of, mustn't end the session.
process.on('unhandledRejection', err => {
  console.error('Unhandled rejection:', err);
});

const controller = new AbortController();

const onSignal = (): void => {
  controller.abort(new Error('Interrupted'));
};

process.once('SIGINT', onSignal);
process.once('SIGTERM', onSignal);

try {
  process.exitCode = await main(process.argv.slice(2), {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
    signal: controller.signal,
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  // What the host leaves running (MCP servers, timers) mustn't keep `boxy` from exiting once it's done.
  setTimeout(() => process.exit(), 2000).unref();
}
