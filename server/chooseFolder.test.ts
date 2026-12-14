import { describe, expect, it } from "vitest";
import {
  isCancelError,
  isPickerAvailable,
  parsePickerOutput,
  pickerScript,
  quoteForAppleScript,
  runPicker,
} from "./chooseFolder.ts";

describe("isPickerAvailable", () => {
  it("is macOS only", () => {
    expect(isPickerAvailable("darwin")).toBe(true);
    expect(isPickerAvailable("linux")).toBe(false);
    expect(isPickerAvailable("win32")).toBe(false);
  });
});

describe("pickerScript", () => {
  /** The statements only, without the `-e` flags between them. */
  const statements = (prompt: string) =>
    pickerScript(prompt).filter((_, i) => i % 2 === 1);

  it("activates through AppKit before the dialog opens", () => {
    const lines = statements("Pick one");
    const activate = lines.findIndex((l) =>
      l.includes("activateIgnoringOtherApps:true"),
    );
    const choose = lines.findIndex((l) => l.includes("choose folder"));
    expect(activate).toBeGreaterThan(-1);
    expect(activate).toBeLessThan(choose);
  });

  it("loads AppKit and the scripting additions first", () => {
    expect(statements("Pick one").slice(0, 2)).toEqual([
      'use framework "AppKit"',
      "use scripting additions",
    ]);
  });

  it("passes each statement as its own -e argument", () => {
    const args = pickerScript("Pick one");
    expect(args.filter((a) => a === "-e")).toHaveLength(5);
    expect(args).toHaveLength(10);
    expect(args.filter((_, i) => i % 2 === 0).every((a) => a === "-e")).toBe(
      true,
    );
  });

  it("asks for a POSIX path, not an AppleScript alias", () => {
    expect(pickerScript("Pick one").at(-1)).toBe("POSIX path of chosen");
  });

  it("embeds the prompt as a quoted literal", () => {
    expect(statements("Pick one")).toContain(
      'set chosen to choose folder with prompt "Pick one"',
    );
  });
});

describe("quoteForAppleScript", () => {
  it("wraps plain text in quotes", () => {
    expect(quoteForAppleScript("hello")).toBe('"hello"');
  });

  it("escapes quotes and backslashes so the literal cannot be broken out of", () => {
    expect(quoteForAppleScript('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteForAppleScript("back\\slash")).toBe('"back\\\\slash"');
  });
});

describe("parsePickerOutput", () => {
  it("strips the trailing slash osascript adds to directories", () => {
    expect(parsePickerOutput("/Users/me/code/repo/\n")).toBe(
      "/Users/me/code/repo",
    );
  });

  it("keeps root intact", () => {
    expect(parsePickerOutput("/\n")).toBe("/");
  });

  it("treats empty output as no choice", () => {
    expect(parsePickerOutput("")).toBeNull();
    expect(parsePickerOutput("  \n ")).toBeNull();
  });

  it("keeps spaces inside a path", () => {
    expect(parsePickerOutput("/Users/me/My Code/repo/\n")).toBe(
      "/Users/me/My Code/repo",
    );
  });
});

describe("isCancelError", () => {
  it("recognizes the AppleScript cancel code", () => {
    expect(isCancelError("execution error: User canceled. (-128)\n")).toBe(
      true,
    );
  });

  it("recognizes the cancel message without the code", () => {
    expect(isCancelError("User canceled.")).toBe(true);
  });

  it("does not swallow a real failure", () => {
    expect(
      isCancelError("execution error: Application isn't running. (-600)\n"),
    ).toBe(false);
  });

  it("survives empty stderr", () => {
    expect(isCancelError("")).toBe(false);
  });
});

// These tests run a real child process through `execFile`. A hand-made error
// object cannot show which fields Node sets on the error.
describe("runPicker", () => {
  /** A Node child that writes to one stream and exits with `code`. */
  const child = (stream: "stdout" | "stderr", text: string, code: number) => [
    "-e",
    `process.${stream}.write(${JSON.stringify(text)}); process.exit(${code});`,
  ];

  it("treats a cancel as no choice", async () => {
    const args = child(
      "stderr",
      "23:89: execution error: User canceled. (-128)\n",
      1,
    );
    await expect(runPicker(process.execPath, args)).resolves.toEqual({
      path: null,
    });
  });

  it("rejects on a real failure", async () => {
    const args = child(
      "stderr",
      "execution error: Application isn't running. (-600)\n",
      1,
    );
    await expect(runPicker(process.execPath, args)).rejects.toThrow(
      /Command failed/,
    );
  });

  it("returns the chosen path", async () => {
    const args = child("stdout", "/Users/me/code/repo/\n", 0);
    await expect(runPicker(process.execPath, args)).resolves.toEqual({
      path: "/Users/me/code/repo",
    });
  });

  it.runIf(process.platform === "darwin")(
    "treats the cancel error of the real osascript as no choice",
    async () => {
      await expect(
        runPicker("osascript", ["-e", "error number -128"]),
      ).resolves.toEqual({ path: null });
    },
  );
});
