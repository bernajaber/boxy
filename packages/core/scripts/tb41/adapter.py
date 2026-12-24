"""Host-side and in-container Boxy agents for Harbor 0.28.0."""

import asyncio
import json
import os
import re
import shlex
import signal
import subprocess
import urllib.request
from contextlib import suppress
from pathlib import Path

from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment, ExecResult
from harbor.environments.docker.docker import DockerEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.trial.paths import TrialPaths

CORE = Path(__file__).resolve().parents[2]
REPO_ROOT = Path(__file__).resolve().parents[4]
CLI_OUT = REPO_ROOT / "apps" / "cli" / "out"


def _cli_setting(name: str, default: str = "") -> str:
    return os.environ.get(f"WERK_CLI_{name}", os.environ.get(f"LOOP_CLI_{name}", default))


NODE_VERSION = _cli_setting("NODE_VERSION", "v24.15.0")
NODE_CACHE_DIR = Path.home() / ".cache" / "n8n-werk" / "tb41"
LEGACY_NODE_CACHE_DIR = Path.home() / ".cache" / "n8n-loop" / "tb41"
OUTPUT_LIMIT = 16_000


def _check_container(container_id: str, logs_dir: Path) -> None:
    if not re.fullmatch(r"[0-9a-f]{64}", container_id):
        raise RuntimeError("Expected a single running Docker task container")
    result = subprocess.run(
        ["docker", "container", "inspect", container_id],
        capture_output=True,
        check=True,
        timeout=10,
    )
    (container,) = json.loads(result.stdout)
    host = container["HostConfig"]
    if (
        container["Id"] != container_id
        or container["State"]["Running"] is not True
        or host["NetworkMode"] != "none"
        or set(container["NetworkSettings"]["Networks"]) != {"none"}
        or host["Privileged"] is not False
        or host["PidMode"] != ""
        or host["IpcMode"] not in ("private", "none")
        or host["CapAdd"]
        or host["Devices"]
    ):
        raise RuntimeError("Expected an unprivileged Docker task with network_mode: none")

    # Harbor mounts three trial-specific directories. Never allow a mount just
    # because its destination looks safe: check its exact host source too.
    paths = TrialPaths(logs_dir.absolute().parent)
    allowed = {
        "/logs/agent": paths.agent_dir,
        "/logs/verifier": paths.verifier_dir,
        "/logs/artifacts": paths.host_artifact_path("main", "/logs/artifacts"),
    }
    for mount in container["Mounts"]:
        source = allowed.get(mount["Destination"])
        if (
            mount["Type"] != "bind"
            or source is None
            or not source.is_dir()
            or source.resolve() != source
            or mount["Source"] != str(source)
        ):
            raise RuntimeError("Unexpected Docker task mount")


def _output(result: ExecResult) -> str:
    text = "\n".join(s for s in (result.stdout, result.stderr) if s)
    suffix = f"\n[exit {result.return_code}]"
    if len(text) + len(suffix) > OUTPUT_LIMIT:
        suffix = "\n[truncated]" + suffix
    return text[: OUTPUT_LIMIT - len(suffix)] + suffix


def _normalize_node_arch(uname_m: str) -> str:
    arch = uname_m.strip().lower()
    if arch in ("x86_64", "amd64"):
        return "x64"
    if arch in ("aarch64", "arm64"):
        return "arm64"
    raise RuntimeError(f"Unsupported container architecture for Node 24: {uname_m!r}")


def _cached_linux_node(arch: str) -> Path:
    """A Linux Node distribution as a .tar.gz (with npm, to install the CLI tarball in the container)."""
    override = _cli_setting("NODE_TARBALL")
    if override:
        path = Path(override)
        if not path.is_file():
            raise RuntimeError(f"Configured Node tarball not found: {path}")
        return path

    tarball = NODE_CACHE_DIR / f"node-{NODE_VERSION}-linux-{arch}.tar.gz"
    if not tarball.is_file():
        legacy = LEGACY_NODE_CACHE_DIR / tarball.name
        if legacy.is_file():
            return legacy
        NODE_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp_tar = tarball.with_suffix(".tmp")
        urllib.request.urlretrieve(
            f"https://nodejs.org/dist/{NODE_VERSION}/{tarball.name}", tmp_tar
        )
        tmp_tar.replace(tarball)
    return tarball


def _cli_tarball() -> Path:
    """The CLI as `pnpm cli:package` packs it: the bundle, with ripgrep, PGlite, sharp and Playwright as dependencies."""
    for pattern in ("werk-cli-*.tgz", "loop-cli-*.tgz"):
        latest = max(CLI_OUT.glob(pattern), key=lambda p: p.stat().st_mtime, default=None)
        if latest:
            return latest
    raise RuntimeError(f"Missing CLI tarball in {CLI_OUT}. Run: pnpm cli:package")


class LoopAgent(BaseAgent):
    @staticmethod
    def name() -> str:
        return "loop"

    def version(self) -> str:
        return "1"

    async def _check_isolation(self, environment: BaseEnvironment) -> None:
        if type(environment) is not DockerEnvironment:
            raise RuntimeError("Boxy requires Harbor's Docker environment")
        # Use Harbor's own project and Compose files, exactly as exec() does.
        ps = await environment._run_docker_compose_command(
            ["ps", "-q"], timeout_sec=10
        )
        await asyncio.to_thread(_check_container, (ps.stdout or "").strip(), self.logs_dir)

    async def setup(self, environment: BaseEnvironment) -> None:
        await self._check_isolation(environment)

    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        await self._check_isolation(environment)
        proc = await asyncio.create_subprocess_exec(
            "pnpm", "exec", "tsx", "scripts/tb41/loop.ts",
            cwd=CORE,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
        try:
            assert proc.stdin and proc.stdout
            reply = {"instruction": instruction}
            while True:
                proc.stdin.write((json.dumps(reply) + "\n").encode())
                await proc.stdin.drain()
                line = await proc.stdout.readline()
                if not line:
                    raise RuntimeError("Boxy exited without a done message")
                message = json.loads(line)
                if not isinstance(message, dict):
                    raise ValueError("Invalid Boxy message")
                if message.get("done") is True and len(message) == 1:
                    proc.stdin.close()
                    if await asyncio.wait_for(proc.wait(), timeout=5):
                        raise RuntimeError("Boxy failed during shutdown")
                    return
                command = message.get("command")
                if not isinstance(command, str) or len(message) != 1:
                    raise ValueError("Expected a single Boxy command")
                await self._check_isolation(environment)
                try:
                    result = await environment.exec(command=command, timeout_sec=120)
                except RuntimeError as exc:
                    if str(exc) != "Command timed out after 120 seconds":
                        raise
                    reply = {"output": "Command timed out after 120 seconds. It may still be running; check its state before retrying."}
                else:
                    reply = {"output": _output(result)}
        except BaseException:
            # Harbor cancels run() on trial timeout. pnpm spawns tsx and Node,
            # so terminating only the direct child would leak the model loop.
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            await proc.communicate()
            raise


class LoopCliAgent(BaseAgent):
    """In-container Boxy CLI agent talking to a host-side metered Vertex proxy."""

    @staticmethod
    def name() -> str:
        return "loop-cli"

    def version(self) -> str:
        return "1"

    async def setup(self, environment: BaseEnvironment) -> None:
        cli = _cli_tarball()
        uname = await environment.exec(command="uname -m", timeout_sec=15)
        if uname.return_code != 0 or not uname.stdout:
            raise RuntimeError(f"Failed to detect container arch: {uname.stderr}")
        arch = _normalize_node_arch(uname.stdout)
        node = await asyncio.to_thread(_cached_linux_node, arch)

        mkdir = await environment.exec(command="mkdir -p /opt/loop/node", timeout_sec=15)
        if mkdir.return_code != 0:
            raise RuntimeError(f"Failed to create /opt/loop: {mkdir.stderr}")

        await environment.upload_file(source_path=node, target_path="/opt/loop/node.tar.gz")
        await environment.upload_file(source_path=cli, target_path="/opt/loop/loop-cli.tgz")
        # npm installs the CLI's native dependencies (ripgrep, sharp…) for the container's platform; it needs the
        # npm registry from the container.
        install = await environment.exec(
            command=(
                "tar -xzf /opt/loop/node.tar.gz -C /opt/loop/node --strip-components=1"
                " && PATH=/opt/loop/node/bin:$PATH npm install --global --prefix /opt/loop"
                " --no-audit --no-fund /opt/loop/loop-cli.tgz"
            ),
            timeout_sec=600,
        )
        if install.return_code != 0:
            raise RuntimeError(f"Failed to install the Boxy CLI: {_output(install)}")

    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        proxy = await asyncio.create_subprocess_exec(
            "pnpm",
            "exec",
            "tsx",
            "scripts/tb41/vertex-proxy.ts",
            "--host",
            "0.0.0.0",
            "--port",
            "0",
            cwd=CORE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
        try:
            assert proxy.stdout
            ready_line = await asyncio.wait_for(proxy.stdout.readline(), timeout=30)
            if not ready_line:
                err = await proxy.stderr.read() if proxy.stderr else b""
                raise RuntimeError(
                    f"Vertex proxy exited before ready: {err.decode(errors='replace')}"
                )
            info = json.loads(ready_line)
            port = int(info["port"])

            base_url = f"http://host.docker.internal:{port}/v1"
            model = _cli_setting("MODEL", "anthropic/claude-opus-5-5")
            effort = _cli_setting("EFFORT", "max")
            # Older CLI tarballs provide the werk or loop binary.
            cli = 'TELEMETRY_DISABLED=1 DO_NOT_TRACK=1 WERK_TEST=1 PATH=/opt/loop/node/bin:$PATH "$cli_bin"'
            data = "--data-dir /opt/loop/data"
            setup = (
                f"{cli} settings set featureFlags '{{\"scriptMode\":true}}' {data} >/dev/null && "
                if _cli_setting("SCRIPT_MODE", "1").lower() not in ("0", "false", "no", "off")
                else ""
            )

            select_cli = 'cli_bin=/opt/loop/bin/boxy; if [ ! -x "$cli_bin" ]; then cli_bin=/opt/loop/bin/werk; fi; if [ ! -x "$cli_bin" ]; then cli_bin=/opt/loop/bin/loop; fi; '
            cmd = select_cli + setup + " ".join(
                [
                    cli,
                    "-p",
                    shlex.quote(instruction),
                    "--model",
                    shlex.quote(model),
                    "--effort",
                    shlex.quote(effort),
                    "--policy",
                    "yolo",
                    "--output",
                    "stream-json",
                    data,
                    "--base-url",
                    shlex.quote(base_url),
                ]
            )

            result = await environment.exec(command=cmd)
            self.logs_dir.mkdir(parents=True, exist_ok=True)
            (self.logs_dir / "loop-cli.jsonl").write_text(
                result.stdout or "", encoding="utf-8"
            )
            if result.stderr:
                (self.logs_dir / "loop-cli.stderr.log").write_text(
                    result.stderr, encoding="utf-8"
                )
            if result.return_code != 0:
                detail = (result.stderr or "").strip() or (result.stdout or "")[-500:].strip()
                raise RuntimeError(
                    f"Boxy CLI exited with status {result.return_code}: {detail[:500]}"
                )
        finally:
            with suppress(ProcessLookupError):
                os.killpg(proxy.pid, signal.SIGTERM)
            try:
                await asyncio.wait_for(proxy.wait(), timeout=5)
            except asyncio.TimeoutError:
                with suppress(ProcessLookupError):
                    os.killpg(proxy.pid, signal.SIGKILL)
                await proxy.communicate()
