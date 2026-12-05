import { describe, test, expect, mock } from "bun:test";
import type { Cookie } from "../../src/core/types.ts";
import { RecoveryRung } from "../../src/auth/recovery.ts";
import { AuthenticationError, RotationRequestError } from "../../src/core/errors.ts";
import type { RotationResult } from "../../src/auth/rotation-client.ts";
import type { SessionState } from "../../src/core/types.ts";

function cookie(name: string, value: string): Cookie {
  return {
    name,
    value,
    domain: ".google.com",
    path: "/",
    expires: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  };
}

const ARMED = {
  secure_1psid: "psid",
  secure_1psidts: "ts",
  cookies: [cookie("__Secure-1PSID", "psid"), cookie("__Secure-1PSIDTS", "ts")],
};

function makeLogger() {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  };
}

interface Overrides {
  l1?: RotationResult;
  l1Impl?: () => Promise<RotationResult>;
  l3?: RotationResult;
  l3Impl?: () => Promise<RotationResult>;
  classify?: SessionState;
  classifyImpl?: () => Promise<SessionState>;
  rearm?: (profile: string) => Promise<typeof ARMED>;
}

// Ladder-order tracker: each fake appends its rung name when called so tests
// can pin L1 -> L3 -> classifier sequencing without reaching into internals.
function makeDeps(overrides: Overrides = {}) {
  const calls: string[] = [];
  const deps = {
    calls,
    rotationClient: {
      rotate: mock(async (): Promise<RotationResult> => {
        calls.push("l1");
        if (overrides.l1Impl) return await overrides.l1Impl();
        return overrides.l1 ?? { rotated: false, ineligible: true };
      }),
    },
    refresher: {
      rotatePsidts: mock(async (): Promise<RotationResult> => {
        calls.push("l3");
        if (overrides.l3Impl) return await overrides.l3Impl();
        return overrides.l3 ?? { rotated: true };
      }),
    },
    cookieStore: {
      load: mock(async () => ({ cookies: [cookie("__Secure-1PSIDTS", "on-disk-ts")] })),
    },
    classifier: {
      classify: mock(async (): Promise<SessionState> => {
        calls.push("classify");
        if (overrides.classifyImpl) return await overrides.classifyImpl();
        return overrides.classify ?? "dead";
      }),
    },
    rearm: mock(async () => {
      calls.push("rearm");
      if (overrides.rearm) return await overrides.rearm("p");
      return ARMED;
    }),
    logger: makeLogger(),
  };
  return deps;
}

describe("RecoveryRung ladder", () => {
  test("L1 mint resolves: re-arm once, L3 never spawned, classifier never consulted", async () => {
    const deps = makeDeps({
      l1: { rotated: true, minted: [cookie("__Secure-1PSIDTS", "minted-ts")] },
      l3: { rotated: false },
      classify: "dead",
    });
    const rung = new RecoveryRung(deps as never);

    const result = await rung.recover("p");

    expect(result.secure_1psidts).toBe("ts");
    expect(deps.calls).toEqual(["l1", "rearm"]);
    expect(deps.refresher.rotatePsidts).not.toHaveBeenCalled();
    expect(deps.classifier.classify).not.toHaveBeenCalled();
    expect(deps.rearm).toHaveBeenCalledTimes(1);
    expect(deps.rearm).toHaveBeenCalledWith("p");
  });

  test("rung order is L1 before L3 before the classifier", async () => {
    const deps = makeDeps({ classify: "dead", l3: { rotated: false } });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).rejects.toBeInstanceOf(AuthenticationError);
    expect(deps.calls).toEqual(["l1", "l3", "classify"]);
  });

  test("L1 ineligible falls to L3; L3 mint succeeds without consulting the classifier", async () => {
    const deps = makeDeps({
      l1: { rotated: false, ineligible: true },
      l3: { rotated: true },
      classify: "dead",
    });
    const rung = new RecoveryRung(deps as never);

    const result = await rung.recover("p");

    expect(result.secure_1psid).toBe("psid");
    expect(deps.calls).toEqual(["l1", "l3", "rearm"]);
    expect(deps.refresher.rotatePsidts).toHaveBeenCalledWith("p", "on-disk-ts", undefined, "recover-p");
    expect(deps.classifier.classify).not.toHaveBeenCalled();
  });

  test.each([
    ["withheld", { rotated: false, withheld: true } as RotationResult],
    ["definitive (401)", { rotated: false, definitive: true } as RotationResult],
    ["error", { rotated: false, error: new RotationRequestError("POST failed") } as RotationResult],
  ])("L1 %s falls to L3", async (_label, l1) => {
    const deps = makeDeps({ l1, l3: { rotated: true }, classify: "dead" });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).resolves.toBe(ARMED);
    expect(deps.refresher.rotatePsidts).toHaveBeenCalledTimes(1);
    expect(deps.classifier.classify).not.toHaveBeenCalled();
  });

  test("L3 receives the on-disk routable PSIDTS as baseline (null when no jar)", async () => {
    const deps = makeDeps({ l1: { rotated: false, ineligible: true } });
    deps.cookieStore.load = mock(async () => {
      throw new Error("no jar");
    });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).resolves.toBe(ARMED);
    expect(deps.refresher.rotatePsidts).toHaveBeenCalledWith("p", null, undefined, "recover-p");
  });

  test.each([
    ["rateLimited", { rotated: false, rateLimited: true } as RotationResult],
    ["inFlight", { rotated: false, inFlight: true } as RotationResult],
  ])("L1 %s does NOT spawn the browser rung — the verdict rung decides", async (_label, l1) => {
    const deps = makeDeps({ l1, classify: "live" });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).resolves.toBe(ARMED);
    expect(deps.refresher.rotatePsidts).not.toHaveBeenCalled();
    expect(deps.calls).toEqual(["l1", "classify", "rearm"]);
  });

  test("both rungs yield no mint ⇒ the classifier is consulted exactly once", async () => {
    const deps = makeDeps({ l1: { rotated: false, ineligible: true }, l3: { rotated: false }, classify: "dead" });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).rejects.toBeInstanceOf(AuthenticationError);
    expect(deps.classifier.classify).toHaveBeenCalledTimes(1);
    expect(deps.classifier.classify).toHaveBeenCalledWith("p");
  });
});

describe("RecoveryRung verdict", () => {
  test("live binding with no mint ⇒ recovery SUCCEEDS (no error) and re-arms", async () => {
    const deps = makeDeps({ l1: { rotated: false, ineligible: true }, l3: { rotated: false }, classify: "live" });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).resolves.toBe(ARMED);
    expect(deps.calls).toEqual(["l1", "l3", "classify", "rearm"]);
    expect(deps.rearm).toHaveBeenCalledTimes(1);
  });

  test("phantom ⇒ recovery SUCCEEDS (authenticated, zero chats) — no signed-out language anywhere", async () => {
    const deps = makeDeps({ l1: { rotated: false, ineligible: true }, l3: { rotated: false }, classify: "phantom" });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).resolves.toBe(ARMED);
    const logged = [
      ...deps.logger.debug.mock.calls,
      ...deps.logger.info.mock.calls,
      ...deps.logger.warn.mock.calls,
      ...deps.logger.error.mock.calls,
    ].map((args) => args.join(" "));
    expect(logged.some((line) => line.includes("signed out"))).toBe(false);
  });

  test("dead ⇒ fatal AuthenticationError, classifier-backed and truthful, with the auth remedy", async () => {
    const deps = makeDeps({ l1: { rotated: false, ineligible: true }, l3: { rotated: false }, classify: "dead" });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).rejects.toBeInstanceOf(AuthenticationError);
    await expect(rung.recover("p")).rejects.toThrow(
      /confirmed signed out server-side by the live session check.*Run 'gemiterm auth' to re-authenticate/s,
    );
    expect(deps.rearm).not.toHaveBeenCalled();
  });

  test("classifier unreachable ⇒ generic 'Session refresh failed' wrap that never claims signed-out", async () => {
    const deps = makeDeps({
      l1: { rotated: false, ineligible: true },
      l3: { rotated: false },
      classifyImpl: async () => {
        throw new Error("probe unavailable");
      },
    });
    const rung = new RecoveryRung(deps as never);

    const err = await rung.recover("p").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthenticationError);
    const message = (err as Error).message;
    expect(message).toMatch(/Session refresh failed for profile 'p'/);
    expect(message).not.toContain("signed out");
    expect(deps.rearm).not.toHaveBeenCalled();
  });

  test("L3 throwing does not short-circuit the verdict rung: live verdict still recovers", async () => {
    const deps = makeDeps({
      l1: { rotated: false, ineligible: true },
      l3Impl: async () => {
        throw new Error("browser gone");
      },
      classify: "live",
    });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).resolves.toBe(ARMED);
    expect(deps.calls).toEqual(["l1", "l3", "classify", "rearm"]);
  });

  test("L3 throwing with a throwing classifier wraps the RUNG error in 'Session refresh failed'", async () => {
    const deps = makeDeps({
      l1: { rotated: false, ineligible: true },
      l3Impl: async () => {
        throw new Error("browser gone");
      },
      classifyImpl: async () => {
        throw new Error("probe unavailable");
      },
    });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).rejects.toThrow(/Session refresh failed for profile 'p' \(browser gone\)/);
  });
});

describe("RecoveryRung re-arm", () => {
  test("every success path re-arms exactly once", async () => {
    const l1Mint = makeDeps({ l1: { rotated: true }, l3: { rotated: false } });
    await new RecoveryRung(l1Mint as never).recover("p");
    expect(l1Mint.rearm).toHaveBeenCalledTimes(1);

    const l3Mint = makeDeps({ l1: { rotated: false, ineligible: true }, l3: { rotated: true } });
    await new RecoveryRung(l3Mint as never).recover("p");
    expect(l3Mint.rearm).toHaveBeenCalledTimes(1);

    const verdictLive = makeDeps({
      l1: { rotated: false, ineligible: true },
      l3: { rotated: false },
      classify: "live",
    });
    await new RecoveryRung(verdictLive as never).recover("p");
    expect(verdictLive.rearm).toHaveBeenCalledTimes(1);

    const verdictPhantom = makeDeps({
      l1: { rotated: false, ineligible: true },
      l3: { rotated: false },
      classify: "phantom",
    });
    await new RecoveryRung(verdictPhantom as never).recover("p");
    expect(verdictPhantom.rearm).toHaveBeenCalledTimes(1);
  });

  test("re-arm failure surfaces AuthenticationError without a second rotation attempt", async () => {
    const deps = makeDeps({
      l1: { rotated: true },
      rearm: async () => {
        throw new AuthenticationError("still broken");
      },
    });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).rejects.toBeInstanceOf(AuthenticationError);
    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(1);
  });

  test("non-auth re-arm failures map to AuthenticationError", async () => {
    const deps = makeDeps({
      l1: { rotated: true },
      rearm: async () => {
        throw new Error("rearm exploded");
      },
    });
    const rung = new RecoveryRung(deps as never);

    await expect(rung.recover("p")).rejects.toThrow(/Session re-arm failed for profile 'p' \(rearm exploded\)/);
  });
});
