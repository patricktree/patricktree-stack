// Playwright global setup that attaches the test run to the Playwright Server container shared by all
// test runs on this machine that use the same Playwright version, starting the container if needed.
import childProcess from "node:child_process";
import net from "node:net";
import os from "node:os";
import timers from "node:timers/promises";
import util from "node:util";

import {
  buildPlaywrightServerImage,
  derivePlaywrightServerImage,
  type PlaywrightServerImage,
} from "./playwright-server-image.ts";

export const PLAYWRIGHT_SERVER_HOST_ENV_VAR_NAME = "PLAYWRIGHT_SERVER_HOST";
export const PLAYWRIGHT_SERVER_PORT_ENV_VAR_NAME = "PLAYWRIGHT_SERVER_PORT";
const PLAYWRIGHT_SERVER_VERSION_LABEL = "patricktree-stack.playwright-server.version";
// Each Apple container is its own lightweight VM, so these bound what the browsers may use. With
// 8 CPUs or 4 GB, WebKit tests of the web-app suite timed out; Docker Desktop's VM had all CPUs and 8 GB.
const CONTAINER_CPUS = String(os.availableParallelism());
const CONTAINER_MEMORY = "8G";
// Starting a container VM and connecting takes a few seconds; the margin covers a busy machine.
const STARTUP_TIMEOUT_MS = 60_000;
// Bounds each `container` call other than the image build, so an unresponsive API server cannot block the run.
const CONTAINER_COMMAND_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 500;
const PROBE_TIMEOUT_MS = 2000;
// Must match the activity marker in `serve.sh`, whose idle timer this file resets.
const ACTIVITY_MARKER_PATH = "/tmp/last-used";
// Well below the 10-minute idle timeout in `serve.sh`, so a missed heartbeat or two does not matter.
const HEARTBEAT_INTERVAL_MS = 60_000;

const execFile = util.promisify(childProcess.execFile);

/** Playwright runs the returned function as global teardown. */
export default async function globalSetup(): Promise<() => void> {
  const { containerName, host, port } = await ensurePlaywrightServer();

  // Workers inherit the environment of the runner process and read the address in the shared configuration.
  // oxlint-disable-next-line node/no-process-env -- Passes the address from global setup to the workers.
  process.env[PLAYWRIGHT_SERVER_HOST_ENV_VAR_NAME] = host;
  // oxlint-disable-next-line node/no-process-env -- Passes the address from global setup to the workers.
  process.env[PLAYWRIGHT_SERVER_PORT_ENV_VAR_NAME] = String(port);

  // UI and watch mode run global setup once and keep the runner process alive between test runs, so
  // the runner keeps the container from stopping while no worker is connected. When the runner exits
  // or crashes, the heartbeat stops and the container's idle timeout takes over.
  const heartbeat = setInterval(() => {
    // A failed heartbeat needs no handling: the next one, or the idle timeout, settles it.
    markContainerAsUsed(containerName).catch(() => {});
  }, HEARTBEAT_INTERVAL_MS);
  // Never keeps a finished run from exiting.
  heartbeat.unref();

  return () => {
    clearInterval(heartbeat);
  };
}

async function ensurePlaywrightServer(): Promise<{
  containerName: string;
  host: string;
  port: number;
}> {
  const image = derivePlaywrightServerImage();
  // The container name contains the image version, so changing the image files never attaches a run
  // to a container of the previous image. `container` rejects a second container with the same name, so
  // the name is the lock that keeps concurrently starting test runs from creating more than one
  // container per version.
  const containerName = `patricktree-stack-playwright-server-${image.imageVersion}`;

  await ensureImage(image);

  const deadline = Date.now() + STARTUP_TIMEOUT_MS;

  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await startContainer({ containerName, image });

      // The container may be stopping because it was idle; the next iteration then starts a new one.
      const address = await readListeningAddress(containerName);
      if (address !== undefined) {
        await markContainerAsUsed(containerName);

        if ((await canConnect(address)) && (await isPlaywrightServer(address))) {
          return { containerName, ...address };
        }
      }
    } catch (error) {
      lastError = error;
    }

    await timers.setTimeout(RETRY_DELAY_MS);
  }

  throw new Error(
    `Playwright Server container "${containerName}" did not become ready within ${STARTUP_TIMEOUT_MS} ms. Inspect it with \`container logs ${containerName}\`.`,
    { cause: lastError },
  );
}

async function ensureImage(image: PlaywrightServerImage): Promise<void> {
  try {
    await runContainerCommand(["image", "inspect", image.tag]);
    return;
  } catch {
    // The image does not exist yet, or `container` is unavailable, which the build below reports.
  }

  // Concurrent first runs may each build the image.
  try {
    await buildPlaywrightServerImage(image);
  } catch (error) {
    throw new Error(
      `Could not build the Playwright Server image "${image.tag}". Apple \`container\` must be installed and running (\`container system start\`).`,
      { cause: error },
    );
  }
}

async function startContainer({
  containerName,
  image,
}: {
  containerName: string;
  image: PlaywrightServerImage;
}): Promise<void> {
  try {
    // No host networking: the container gets its own IP on the default network, which the host
    // reaches directly. Browsers reach the host's loopback through `exposeNetwork` in
    // `playwright-docker.ts`.
    await runContainerCommand([
      "run",
      "--detach",
      "--remove",
      "--init",
      "--user",
      "pwuser",
      "--cpus",
      CONTAINER_CPUS,
      "--memory",
      CONTAINER_MEMORY,
      "--name",
      containerName,
      "--label",
      `${PLAYWRIGHT_SERVER_VERSION_LABEL}=${image.playwrightVersion}`,
      image.tag,
      "./serve.sh",
    ]);
  } catch (error) {
    // Another test run started the container first.
    if (/already exists|is already in use/i.test(readStderr(error))) {
      return;
    }

    throw error;
  }
}

type ListeningAddress = { host: string; port: number };

/** Returns undefined while the container is not running or its server has not printed its port yet. */
async function readListeningAddress(containerName: string): Promise<ListeningAddress | undefined> {
  const { stdout: inspectOutput } = await runContainerCommand(["inspect", containerName]);
  const status = readContainerStatus(inspectOutput);
  if (status?.state !== "running" || status.host === undefined) {
    return undefined;
  }
  const { host } = status;

  // `serve.sh` forwards the server output, including this line, to the container logs.
  const { stdout: logs } = await runContainerCommand(["logs", containerName]);
  const port = /Listening on ws:\/\/0\.0\.0\.0:(?<port>\d+)/.exec(logs)?.groups?.["port"];
  return port === undefined ? undefined : { host, port: Number(port) };
}

/**
 * `container inspect` prints a JSON array with one object per container, whose `status` holds the
 * state and the networks, each with an IPv4 address in CIDR notation such as `192.168.64.4/24`.
 */
function readContainerStatus(
  inspectOutput: string,
): { state: unknown; host: string | undefined } | undefined {
  const parsed: unknown = JSON.parse(inspectOutput);
  const snapshot: unknown = Array.isArray(parsed) ? parsed[0] : undefined;
  if (typeof snapshot !== "object" || snapshot === null || !("status" in snapshot)) {
    return undefined;
  }
  const { status } = snapshot;
  if (typeof status !== "object" || status === null || !("state" in status)) {
    return undefined;
  }
  const network: unknown =
    "networks" in status && Array.isArray(status.networks) ? status.networks[0] : undefined;
  const host =
    typeof network === "object" &&
    network !== null &&
    "ipv4Address" in network &&
    typeof network.ipv4Address === "string"
      ? network.ipv4Address.split("/")[0]
      : undefined;
  return { state: status.state, host };
}

/** Resets the idle timer of `serve.sh` in the container. */
async function markContainerAsUsed(containerName: string): Promise<void> {
  await runContainerCommand(["exec", containerName, "touch", ACTIVITY_MARKER_PATH]);
}

function runContainerCommand(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFile("container", args, { timeout: CONTAINER_COMMAND_TIMEOUT_MS });
}

function canConnect({ host, port }: ListeningAddress): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 1000 });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
}

/** Playwright Server answers a plain HTTP request to its root with "Running". */
async function isPlaywrightServer({ host, port }: ListeningAddress): Promise<boolean> {
  try {
    const response = await fetch(`http://${host}:${port}/`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return response.ok && (await response.text()) === "Running";
  } catch {
    return false;
  }
}

function readStderr(error: unknown): string {
  if (typeof error === "object" && error !== null && "stderr" in error) {
    return String(error.stderr);
  }

  return "";
}
