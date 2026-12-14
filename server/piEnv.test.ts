import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { piEnv } from "./piEnv.ts";

let prior: string | undefined;

beforeEach(() => {
  prior = process.env.NODE_ENV;
});

afterEach(() => {
  if (prior === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = prior;
  delete process.env.PWUI_PI_ENV_TEST_CANARY;
});

describe("piEnv", () => {
  // `npm start` sets this value for the board. In a project it makes
  // `npm ci` skip devDependencies, and React then has no `act`.
  it("does not give the board's NODE_ENV to pi", () => {
    process.env.NODE_ENV = "production";
    expect(piEnv()).not.toHaveProperty("NODE_ENV");
    // The board keeps its own value.
    expect(process.env.NODE_ENV).toBe("production");
  });

  it("keeps the other variables of the board", () => {
    process.env.PWUI_PI_ENV_TEST_CANARY = "ambient";
    const env = piEnv();
    expect(env.PWUI_PI_ENV_TEST_CANARY).toBe("ambient");
    expect(env.PATH).toBe(process.env.PATH);
  });

  it("applies the given variables last, a NODE_ENV included", () => {
    process.env.NODE_ENV = "production";
    process.env.PWUI_PI_ENV_TEST_CANARY = "ambient";
    expect(
      piEnv({ NODE_ENV: "test", PWUI_PI_ENV_TEST_CANARY: "configured" }),
    ).toMatchObject({
      NODE_ENV: "test",
      PWUI_PI_ENV_TEST_CANARY: "configured",
    });
  });
});
