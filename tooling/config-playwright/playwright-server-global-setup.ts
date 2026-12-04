// Playwright global setup that attaches the test run to the Playwright Server container shared by all
// test runs on this machine that use the same Playwright version, starting the container if needed.
import childProcess from "node:child_process";
import timers from "node:timers/promises";
import util from "node:util";

import {
  buildPlaywrightServerImage,
  derivePlaywrightServerImage,
  type PlaywrightServerImage,
} from "./playwright-server-image.ts";

export const PLAYWRIGHT_SERVER_PORT_ENV_VAR_NAME = "PLAYWRIGHT_SERVER_PORT";
const PLAYWRIGHT_SERVER_VERSION_LABEL = "patricktree-stack.playwright-server.version";
// Must match the port in `serve.sh`. Docker publishes it on a free loopback port of the host.
const CONTAINER_PORT = 3000;
// Starting a container and connecting takes about two seconds; the margin covers a busy machine.
const STARTUP_TIMEOUT_MS = 30_000;
// Bounds each Docker call other than the image build, so an unresponsive Docker daemon cannot block the run.
const DOCKER_COMMAND_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 500;
const PROBE_TIMEOUT_MS = 2000;
// Must match the activity marker in `serve.sh`, whose idle timer this file resets.
const ACTIVITY_MARKER_PATH = "/tmp/last-used";
// Well below the 10-minute idle timeout in `serve.sh`, so a missed heartbeat or two does not matter.
const HEARTBEAT_INTERVAL_MS = 60_000;

const execFile = util.promisify(childProcess.execFile);

/** Playwright runs the returned function as global teardown. */
export default async function globalSetup(): Promise<() => void> {
  const { containerName, port } = await ensurePlaywrightServer();

  // Workers inherit the environment of the runner process and read the port in the shared configuration.
  // oxlint-disable-next-line node/no-process-env -- Passes the port from global setup to the workers.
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

async function ensurePlaywrightServer(): Promise<{ containerName: string; port: number }> {
  const image = derivePlaywrightServerImage();
  // The container name contains the image version, so changing the image files never attaches a run
  // to a container of the previous image. Docker rejects a second container with the same name, so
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
      const port = await readPublishedPort(containerName);
      if (port !== undefined) {
        await markContainerAsUsed(containerName);

        // Docker accepts connections on the published port before the server in the container
        // listens, so only an answer from Playwright Server shows that the container is ready.
        if (await isPlaywrightServer(port)) {
          return { containerName, port };
        }
      }
    } catch (error) {
      lastError = error;
    }

    await timers.setTimeout(RETRY_DELAY_MS);
  }

  throw new Error(
    `Playwright Server container "${containerName}" did not become ready within ${STARTUP_TIMEOUT_MS} ms. Inspect it with \`docker logs ${containerName}\`.`,
    { cause: lastError },
  );
}

async function ensureImage(image: PlaywrightServerImage): Promise<void> {
  try {
    await runDocker(["image", "inspect", image.tag]);
    return;
  } catch {
    // The image does not exist yet, or Docker is unavailable, which the build below reports.
  }

  // Concurrent first runs may each build the image.
  try {
    await buildPlaywrightServerImage(image);
  } catch (error) {
    throw new Error(
      `Could not build the Playwright Server image "${image.tag}". Docker must be installed and running.`,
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
    await runDocker([
      "run",
      "--detach",
      "--rm",
      "--init",
      "--user",
      "pwuser",
      "--publish",
      `127.0.0.1::${CONTAINER_PORT}`,
      "--name",
      containerName,
      "--label",
      `${PLAYWRIGHT_SERVER_VERSION_LABEL}=${image.playwrightVersion}`,
      image.tag,
      "./serve.sh",
    ]);
  } catch (error) {
    // Another test run started the container first.
    if (readStderr(error).includes("is already in use")) {
      return;
    }

    throw error;
  }
}

/** Returns undefined while the container is not running. */
async function readPublishedPort(containerName: string): Promise<number | undefined> {
  const { stdout: runningState } = await runDocker([
    "inspect",
    "--format",
    "{{.State.Running}}",
    containerName,
  ]);
  if (runningState.trim() !== "true") {
    return undefined;
  }

  // Prints the host address of the published port, such as "127.0.0.1:55123".
  const { stdout: published } = await runDocker(["port", containerName, `${CONTAINER_PORT}/tcp`]);
  const port = /:(?<port>\d+)\s*$/m.exec(published)?.groups?.["port"];
  return port === undefined ? undefined : Number(port);
}

/** Resets the idle timer of `serve.sh` in the container. */
async function markContainerAsUsed(containerName: string): Promise<void> {
  await runDocker(["exec", containerName, "touch", ACTIVITY_MARKER_PATH]);
}

function runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFile("docker", args, { timeout: DOCKER_COMMAND_TIMEOUT_MS });
}

/** Playwright Server answers a plain HTTP request to its root with "Running". */
async function isPlaywrightServer(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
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
