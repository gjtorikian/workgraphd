/**
 * The native macOS folder chooser.
 *
 * A browser cannot hand back an absolute filesystem path: `<input type="file"
 * webkitdirectory>` yields sandboxed File handles and relative names, and the
 * registry stores real paths. This server runs on the user's own machine, so
 * it asks the OS for the path instead of asking the user to type one.
 *
 * Nothing here touches the registry — the client takes the returned path and
 * posts it to `POST /api/projects`, which keeps the validation in exactly
 * one place.
 */
import { execFile } from "node:child_process";
import type { ChosenFolder } from "../shared/types.ts";

/** The dialog blocks on a human deciding, so the cap is generous. */
export const PICKER_TIMEOUT_MS = 5 * 60_000;

/** AppleScript's own code for "user pressed Cancel". */
const CANCEL_CODE = -128;

/** Only macOS ships `osascript`; every other platform gets an honest refusal. */
export function isPickerAvailable(
  platform: string = process.platform,
): boolean {
  return platform === "darwin";
}

/**
 * AppKit makes osascript the frontmost app before the dialog opens. The
 * AppleScript `activate` statement leaves the browser in front on macOS 26,
 * and then the dialog has no keyboard focus. osascript activates itself, so
 * this needs no Automation permission, unlike a `tell` to System Events.
 *
 * macOS can refuse the activation when a second dialog opens a few seconds
 * after the first. The dialog then opens on top of the browser without focus.
 */
const ACTIVATE_SELF =
  "current application's NSApplication's sharedApplication()'s activateIgnoringOtherApps:true";

export function pickerScript(prompt: string): string[] {
  return [
    "-e",
    'use framework "AppKit"',
    "-e",
    "use scripting additions",
    "-e",
    ACTIVATE_SELF,
    "-e",
    `set chosen to choose folder with prompt ${quoteForAppleScript(prompt)}`,
    "-e",
    "POSIX path of chosen",
  ];
}

/**
 * AppleScript string literals only escape backslash and double quote, and the
 * prompt is ours rather than user input — but the picker is a shell-adjacent
 * surface, so it gets quoted properly regardless.
 */
export function quoteForAppleScript(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * `POSIX path of` always ends a directory with "/", which is not how the
 * registry stores paths. Root stays "/" — stripping that would produce "".
 */
export function parsePickerOutput(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (trimmed === "") return null;
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

/**
 * Cancel is a normal outcome, not a failure. `stderr` is the text that the
 * command wrote, which is the third argument of the `execFile` callback. The
 * callback form of `execFile` does not set `error.stderr`.
 */
export function isCancelError(stderr: string): boolean {
  return stderr.includes(`(${CANCEL_CODE})`) || /user canceled/i.test(stderr);
}

/**
 * Run the chooser command and map its result to an answer. A test can give a
 * different command, and then the real `execFile` error shape stays covered.
 */
export function runPicker(file: string, args: string[]): Promise<ChosenFolder> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: PICKER_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error) {
          if (isCancelError(stderr)) {
            resolve({ path: null });
            return;
          }
          reject(error);
          return;
        }
        resolve({ path: parsePickerOutput(stdout) });
      },
    );
  });
}

/**
 * Open the chooser and resolve with the picked path, or `{ path: null }` when
 * the user dismissed it. Rejects only on a genuine failure.
 */
export function chooseFolder(
  prompt = "Choose a repo to watch",
): Promise<ChosenFolder> {
  return runPicker("osascript", pickerScript(prompt));
}
