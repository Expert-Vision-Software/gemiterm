import { describe, test, expect, mock } from "bun:test";
import { existsSync } from "node:fs";
import {
  runRefresh,
  refreshRunnerEntryPath,
  spawnDetachedRefreshRunner,
} from "../../src/auth/refresh-runner.ts";
import type { RunnerLock } from "../../src/auth/refresh-runner-lock.ts";
import type { RotationResult as L1Result } from "../../src/auth/rotation-client.ts";
import { RotationRequestError } from "../../src/core/errors.ts";
import {
  getConfigDir,
  getLogFilePath,
  resolvePath,
} from "../../src/infrastructure/path-utils.ts";

function openLock(): RunnerLock {
  return { tryAcquire: mock(async () => true), release: mock(async () => {}) };
}

describe("refreshRunnerEntryPath", () => {
  test("resolves to the actual refresh-runner.ts file next to the module", () => {
    const normalized = refreshRunnerEntryPath().replaceAll("\\", "/");
    expect(normalized.endsWith("src/auth/refresh-runner.ts")).toBe(true);
    expect(existsSync(refreshRunnerEntryPath())).toBe(true);
  });
});

function makeLogger() {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  };
}

const ON_DISK_JAR = {
  cookies: [{ name: "__Secure-1PSIDTS", value: "on-disk-ts" }],
  snapshot: new Map(),
};

interface RunnerDepsOverrides {
  l1?: L1Result;
  l1Impl?: () => Promise<L1Result>;
  l3?: { rotated: boolean };
  l3Impl?: () => Promise<{ rotated: boolean }>;
  l3Throws?: Error;
  loadThrows?: Error;
  releaseLock?: (profile: string) => Promise<void>;
}

// Ladder-order tracker (recovery.test.ts convention): each fake rung appends
// its name so the tests pin L1 -> L3 sequencing without reaching into
// internals.
function makeRunRefreshDeps(overrides: RunnerDepsOverrides = {}) {
  const calls: string[] = [];
  const deps = {
    calls,
    rotationClient: {
      rotate: mock(async (): Promise<L1Result> => {
        calls.push("l1");
        if (overrides.l1Impl) return await overrides.l1Impl();
        return overrides.l1 ?? { rotated: true };
      }),
    },
    refresher: {
      rotatePsidts: mock(async (_profile: string, _baseline: string | null) => {
        calls.push("l3");
        if (overrides.l3Throws) throw overrides.l3Throws;
        if (overrides.l3Impl) return await overrides.l3Impl();
        return overrides.l3 ?? { rotated: true };
      }),
    },
    cookieStore: {
      load: overrides.loadThrows
        ? mock(async () => {
            throw overrides.loadThrows;
          })
        : mock(async () => ON_DISK_JAR),
    },
    logger: makeLogger(),
    releaseLock: overrides.releaseLock ?? mock(async () => {}),
  };
  return deps;
}

describe("runRefresh (L1-first, ticket #45)", () => {
  test("tries the L1 HTTP rung BEFORE the browser rung", async () => {
    const deps = makeRunRefreshDeps({ l1: { rotated: false, ineligible: true }, l3: { rotated: true } });

    const result = await runRefresh("p", deps as never);

    expect(deps.calls[0]).toBe("l1");
    expect(result.rotated).toBe(true);
  });

  test("an L1 mint skips the browser rung entirely and still releases the lock (decision D1)", async () => {
    const releaseLock = mock(async () => {});
    const deps = makeRunRefreshDeps({ l1: { rotated: true, minted: [] }, releaseLock });

    const result = await runRefresh("p", deps as never);

    expect(result.rotated).toBe(true);
    expect(deps.refresher.rotatePsidts).not.toHaveBeenCalled();
    expect(deps.calls).toEqual(["l1"]);
    expect(releaseLock).toHaveBeenCalledWith("p");
  });

  test.each([
    ["ineligible", { rotated: false, ineligible: true } as L1Result],
    ["withheld", { rotated: false, withheld: true } as L1Result],
    ["definitive (401)", { rotated: false, definitive: true } as L1Result],
    ["error", { rotated: false, error: new RotationRequestError("POST failed") } as L1Result],
  ])("L1 %s falls through to the browser rung with the on-disk baseline", async (_label, l1) => {
    const deps = makeRunRefreshDeps({ l1, l3: { rotated: true } });

    const result = await runRefresh("p", deps as never);

    expect(result.rotated).toBe(true);
    expect(deps.calls).toEqual(["l1", "l3"]);
    expect(deps.refresher.rotatePsidts).toHaveBeenCalledWith("p", "on-disk-ts");
  });

  test.each([
    ["rateLimited", { rotated: false, rateLimited: true } as L1Result],
    ["inFlight", { rotated: false, inFlight: true } as L1Result],
  ])("L1 %s does NOT open a browser — a rotation just landed or is in flight", async (_label, l1) => {
    const deps = makeRunRefreshDeps({ l1 });

    const result = await runRefresh("p", deps as never);

    expect(result.rotated).toBe(false);
    expect(deps.calls).toEqual(["l1"]);
    expect(deps.refresher.rotatePsidts).not.toHaveBeenCalled();
  });

  test("an L1 contract violation degrades to 'L1 failed' and still reaches the browser rung", async () => {
    const deps = makeRunRefreshDeps({
      l1Impl: async () => {
        throw new Error("rotation client exploded");
      },
      l3: { rotated: true },
    });

    const result = await runRefresh("p", deps as never);

    expect(result.rotated).toBe(true);
    expect(deps.calls).toEqual(["l1", "l3"]);
    expect(deps.logger.warn).toHaveBeenCalledWith(expect.stringContaining("rotation client exploded"));
  });

  test("missing jar degrades to null baseline; L1 still runs first, L3 gets null", async () => {
    const deps = makeRunRefreshDeps({ loadThrows: new Error("No storage state found"), l1: { rotated: false, ineligible: true } });

    const result = await runRefresh("p", deps as never);

    expect(result.rotated).toBe(true);
    expect(deps.refresher.rotatePsidts).toHaveBeenCalledWith("p", null);
  });

  test("browser-rung failures are logged, never thrown", async () => {
    const deps = makeRunRefreshDeps({
      l1: { rotated: false, ineligible: true },
      l3Throws: new Error("browser exploded"),
    });

    const result = await runRefresh("p", deps as never);

    expect(result.rotated).toBe(false);
    expect(deps.logger.warn).toHaveBeenCalledWith(expect.stringContaining("browser exploded"));
  });

  test("the lock is released on every path", async () => {
    // L1 mint
    const mint = makeRunRefreshDeps({});
    await runRefresh("p", mint as never);
    expect(mint.releaseLock).toHaveBeenCalledWith("p");

    // L1 failure -> L3 success
    const l3Success = makeRunRefreshDeps({ l1: { rotated: false, ineligible: true } });
    await runRefresh("p", l3Success as never);
    expect(l3Success.releaseLock).toHaveBeenCalledWith("p");

    // L1 failure -> L3 throws
    const l3Throws = makeRunRefreshDeps({ l1: { rotated: false, ineligible: true }, l3Throws: new Error("x") });
    await runRefresh("p", l3Throws as never);
    expect(l3Throws.releaseLock).toHaveBeenCalledWith("p");

    // L1 throws -> L3 throws
    const bothThrow = makeRunRefreshDeps({
      l1Impl: async () => {
        throw new Error("l1");
      },
      l3Throws: new Error("l3"),
    });
    await runRefresh("p", bothThrow as never);
    expect(bothThrow.releaseLock).toHaveBeenCalledWith("p");
  });

  test("still logs the start line and the rotated outcome", async () => {
    const deps = makeRunRefreshDeps({ l1: { rotated: false, ineligible: true }, l3: { rotated: true } });

    await runRefresh("p", deps as never);

    expect(deps.logger.info).toHaveBeenCalledWith(expect.stringContaining("starting"));
    expect(deps.logger.info).toHaveBeenCalledWith(expect.stringContaining("rotated=true"));
  });
});

interface SpawnCapture {
  cmd: string[];
  opts: {
    stdin: unknown;
    stdout: unknown;
    stderr: unknown;
    detached: unknown;
    windowsHide: unknown;
    env: Record<string, string | undefined>;
  };
}

describe("spawnDetachedRefreshRunner", () => {
  test("spawns detached with stdout+stderr on the config-dir log fd and an absolute GEMITERM_CONFIG_DIR", async () => {
    const openedPaths: string[] = [];
    const spawns: SpawnCapture[] = [];
    await spawnDetachedRefreshRunner("p", {
      lock: openLock(),
      openLogFd: (path) => {
        openedPaths.push(path);
        return 77;
      },
      spawn: (cmd, opts) => {
        spawns.push({ cmd, opts: opts as unknown as SpawnCapture["opts"] });
        return { exited: Promise.resolve(0) };
      },
    });

    expect(openedPaths).toEqual([getLogFilePath()]);
    expect(spawns).toHaveLength(1);
    expect(spawns[0].cmd).toEqual([process.execPath, refreshRunnerEntryPath(), "p"]);
    expect(spawns[0].opts.detached).toBe(true);
    expect(spawns[0].opts.stdin).toBe("ignore");
    expect(spawns[0].opts.stdout).toBe(77);
    expect(spawns[0].opts.stderr).toBe(77);
    expect(spawns[0].opts.windowsHide).toBe(true);
    expect(spawns[0].opts.env.GEMITERM_CONFIG_DIR).toBe(resolvePath(getConfigDir()));
  });

  test("falls back to ignored stdio when the log fd cannot be opened", async () => {
    const spawns: SpawnCapture[] = [];
    await spawnDetachedRefreshRunner("p", {
      lock: openLock(),
      openLogFd: () => {
        throw new Error("cannot open log");
      },
      spawn: (cmd, opts) => {
        spawns.push({ cmd, opts: opts as unknown as SpawnCapture["opts"] });
        return { exited: Promise.resolve(0) };
      },
    });

    expect(spawns).toHaveLength(1);
    expect(spawns[0].opts.detached).toBe(true);
    expect(spawns[0].opts.windowsHide).toBe(true);
    expect(spawns[0].opts.stdout).toBe("ignore");
    expect(spawns[0].opts.stderr).toBe("ignore");
  });

  test("skips the spawn when a fresh single-flight lock is held", async () => {
    const spawns: SpawnCapture[] = [];
    await spawnDetachedRefreshRunner("p", {
      lock: { tryAcquire: mock(async () => false), release: mock(async () => {}) },
      openLogFd: () => 77,
      spawn: (cmd, opts) => {
        spawns.push({ cmd, opts: opts as unknown as SpawnCapture["opts"] });
        return { exited: Promise.resolve(0) };
      },
    });

    expect(spawns).toHaveLength(0);
  });

  test("releases the lock when the spawn itself throws", async () => {
    const lock = openLock();
    await spawnDetachedRefreshRunner("p", {
      lock,
      openLogFd: () => 77,
      spawn: () => {
        throw new Error("no exec");
      },
    });

    expect(lock.release).toHaveBeenCalledWith("p");
  });
});
