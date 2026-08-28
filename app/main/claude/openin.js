"use strict";
/* "Open in Claude Code" — resume the SAME session, interactively.
 *
 * Two measured facts shape this:
 *
 *   1. `--resume <id>` is scoped to the working directory. Resuming from
 *      anywhere else fails with "No conversation found with session ID". The
 *      chat's stored cwd is therefore mandatory, not decorative.
 *
 *   2. Interactive Claude Code needs a real TTY. Spawned with pipes it emitted
 *      zero bytes and exited 1. So a terminal window is opened rather than
 *      attempting to render its interface inside Research OS.
 *
 * TWO targets, because the desktop app is the nicer place to land:
 *
 *   desktop  -> claude://resume?session=<uuid>
 *   terminal -> claude --resume <uuid>, in a real console
 *
 * The desktop route is no longer a guess. The handler in the app reads
 * `searchParams.get("session")`, validates it against a plain UUID regex, and
 * calls `importCliSession(id)`. Measured on a throwaway CLI session: the
 * session id is preserved, the conversation survives intact, and no second
 * session is created — the app re-serialises the transcript into the folder
 * for the canonical spelling of the same working directory. (The separate
 * `claude-cli://` handler is still NOT used: its grammar is undocumented.)
 *
 * A new session is never created — no --fork-session, no bare `claude`.
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/* The desktop app's own deep link. Validated the same way the app validates
   it, so a malformed id fails here rather than as a silent no-op over there. */
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function desktopResumeUri(sessionId){
  if (!sessionId) throw new Error("This chat has no Claude Code session.");
  if (!UUID.test(String(sessionId)))
    throw new Error("Claude Code's desktop app only accepts a UUID session id; got: " + sessionId);
  return "claude://resume?session=" + sessionId;
}

/* dryRun returns exactly what would be launched without launching it, so the
   command can be asserted in tests without opening windows. */
function openInTerminal({ claudePath, sessionId, cwd, dryRun = false }){
  if (!claudePath) throw new Error("Claude Code was not found.");
  if (!sessionId) throw new Error("This chat has no Claude Code session.");
  try {
    if (!fs.statSync(cwd).isDirectory())
      throw new Error("The working directory for this chat is not a directory: " + cwd);
  } catch {
    throw new Error("The working directory for this chat no longer exists: " + cwd);
  }

  const command = ["--resume", sessionId];

  if (process.platform === "win32"){
    /* The command goes into a small script rather than onto the command line.
       Building it inline meant nesting quotes through `start`, `cmd /k` and
       `&&`; Node escapes quotes when it assembles a Windows command line, so
       cmd received `start \"Claude Code\"` and tried to run THAT as a program.
       A script file has no quoting to get wrong: one argument, no `&&`, and
       the paths sit on their own lines. */
    const script = path.join(os.tmpdir(), "research-os-resume-" + sessionId + ".cmd");
    const body = [
      "@echo off",
      "title Research OS - Claude Code",
      'cd /d "' + cwd + '"',
      '"' + claudePath + '" ' + command.join(" "),
      "echo.",
      "echo This Claude Code session has ended. Press any key to close.",
      "pause > nul",
      ""
    ].join("\r\n");

    if (dryRun) return { opened: false, dryRun: true, how: "windows-console",
                         sessionId, cwd, script, scriptBody: body,
                         argv: ["cmd.exe", "/c", "start", "", script],
                         command: "claude " + command.join(" ") };

    fs.writeFileSync(script, body);
    /* `start` gives the child its own console — the TTY interactive Claude Code
       needs, and the thing the piped probe lacked. The empty argument is
       start's window title, which must be present or start treats the script
       path as the title and opens nothing. */
    const child = spawn("cmd.exe", ["/c", "start", "", script],
                        { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
    return { opened: true, how: "windows-console", sessionId, cwd, script,
             command: "claude " + command.join(" ") };
  }

  if (process.platform === "darwin"){
    const script = 'tell application "Terminal" to do script ' +
      JSON.stringify("cd " + shellQuote(cwd) + " && " + shellQuote(claudePath) + " --resume " + sessionId) +
      '\ntell application "Terminal" to activate';
    if (dryRun) return { opened: false, dryRun: true, how: "macos-terminal",
                         sessionId, cwd, argv: ["osascript", "-e", script],
                         command: "claude " + command.join(" ") };
    const child = spawn("osascript", ["-e", script],
                        { detached: true, stdio: "ignore" });
    child.unref();
    return { opened: true, how: "macos-terminal", sessionId, cwd,
             command: "claude " + command.join(" ") };
  }

  /* Linux has no single terminal. The first one present wins; if none is
     found the caller is told the exact command to run rather than being left
     with a silent no-op. */
  const candidates = ["x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal", "xterm"];
  for (const term of candidates){
    try {
      const child = spawn(term, ["-e", "bash", "-lc",
        "cd " + shellQuote(cwd) + " && " + shellQuote(claudePath) + " --resume " + sessionId + "; exec bash"],
        { detached: true, stdio: "ignore" });
      child.unref();
      return { opened: true, how: term, sessionId, cwd,
               command: "claude " + command.join(" ") };
    } catch { /* try the next one */ }
  }

  return { opened: false, sessionId, cwd,
           command: "claude " + command.join(" "),
           reason: "No terminal emulator was found. Run this command in " + cwd + "." };
}

const shellQuote = (s) => "'" + String(s).split("'").join("'\\''") + "'";

module.exports = { openInTerminal, desktopResumeUri };
