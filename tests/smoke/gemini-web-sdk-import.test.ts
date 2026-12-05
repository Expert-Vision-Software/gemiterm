import { describe, test, expect } from "bun:test";

describe("gemini-web-sdk import regression", () => {
  test("Gemini export exists and is a function (ESM)", async () => {
    const geminiReverse = await import("gemini-web-sdk");
    expect(geminiReverse.Gemini).toBeDefined();
    expect(typeof geminiReverse.Gemini).toBe("function");
  });

  // The client wrapper resolves the SDK through `require()` (gemini-client-wrapper.ts
  // getRealDeps). 3.0.0 ships a dual ESM/CJS build; this pins the CJS resolution
  // path under Bun against the real package.
  test("require() resolves the 3.0.0 CJS build under Bun", () => {
    const geminiReverse = require("gemini-web-sdk");
    expect(geminiReverse.Gemini).toBeDefined();
    expect(typeof geminiReverse.Gemini).toBe("function");
    const client = new geminiReverse.Gemini({
      cookies: { "__Secure-1PSID": "dummy", OSID: "dummy-osid" },
    });
    expect(client.cookies["__Secure-1PSID"]).toBe("dummy");
    expect(client.cookies["OSID"]).toBe("dummy-osid");
  });
});
