# @patricktree-stack/config-playwright

Shared Playwright configuration that runs the browsers in a Playwright Server Docker container, so visual assertions match across host operating systems. See [Consistent visual assertions via Playwright Server in Docker](https://patricktree.me/blog/consistent-visual-assertions-via-playwright-server-in-docker) for the rationale.

## Usage

Spread the shared configuration into the package's `playwright.config.ts`:

```ts
import { defineConfig } from "@playwright/test";

import { createPlaywrightDockerConfig } from "@patricktree-stack/config-playwright/playwright-docker";

export default defineConfig({
  ...createPlaywrightDockerConfig(),
  testDir: "./tests",
});
```

The configuration sets `globalSetup` to attach the run to the Playwright Server. A package that needs its own global setup must pass both, for example as an array. Set `PWDEBUG=1` to run headed browsers on the host instead of in Docker.

## Shared Playwright Server container

All test runs on a machine that use the same Playwright version share one Playwright Server container. Global setup attaches a run to that container and starts it when none is running. Each worker connects to it and gets its own browser, so concurrent runs stay isolated.

The first run on a machine builds the image `patricktree-stack/playwright-server:v<version>-<hash>` from [`playwright-server-image`](playwright-server-image/) ([derivation](#playwright-server-image)). The hash covers the image files, so changing them builds a new image. Later runs reuse the image.

The container name is derived from the image tag. Docker rejects a second container with the same name, so runs that start at the same time end up with one container. The container runs on Docker's default bridge network. The server listens on a fixed port inside the container, Docker publishes it on a loopback port of the host that the operating system assigns, and each run reads that port with `docker port`. The browsers reach servers on the host's loopback, such as the app under test, through their connection to the server (`exposeNetwork: "<loopback>"`), since the container's loopback is its own. Host networking is not used, so the container works on any Docker engine that publishes ports, such as Colima, not only on engines whose host networking reaches the Mac; on Docker Desktop for macOS, about 2–10% of new connections from a host-network container to the host also never completed.

Test runs never stop the container. It stops itself once no client has been connected for 10 minutes, and `--rm` removes it. While a test runner process is alive, including between runs in UI mode, it sends a heartbeat every minute, so the container does not stop under an open UI. A runner that exits or crashes stops sending heartbeats.

The containers carry the label `patricktree-stack.playwright-server.version=<version>`. List or remove all of them:

```sh
docker ps --filter label=patricktree-stack.playwright-server.version
docker rm --force $(docker ps --quiet --filter label=patricktree-stack.playwright-server.version)
```

Removing a container fails the test runs that are using it.

## Playwright Server image

The `playwright-server-image` export derives and builds the image that global setup runs, for tooling that keys or prepares it, such as a cache key that must change when the image changes:

```ts
import {
  buildPlaywrightServerImage,
  derivePlaywrightServerImage,
} from "@patricktree-stack/config-playwright/playwright-server-image";

const image = derivePlaywrightServerImage();
// image.tag is "patricktree-stack/playwright-server:v<version>-<hash>"
await buildPlaywrightServerImage(image);
```

`derivePlaywrightServerImage` returns the Playwright version this package resolves, the image's build context, its tag and the tag of the base image the Dockerfile builds on. `buildPlaywrightServerImage` runs `docker build` with a five-minute timeout and builds the image even when it exists. Global setup uses both, so tooling that imports them keys and builds the same image the test runs use.
