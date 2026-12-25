// managed-by: review-kit-hooks
// Thin fail-open review-kit workflow guard for OpenCode v1 and v2.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function resolveReviewKitBin() {
  const candidates = [
    process.env.REVIEW_KIT_BIN,
    path.join(os.homedir(), ".local", "bin", "review-kit"),
    path.join(os.homedir(), "vibecoding", "review-kit", "bin", "review-kit"),
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return "review-kit";
}
const EXTRA_ARGS = [];
const SHELL_TOOLS = new Set(["bash", "shell", "terminal"]);

function invokeHook(eventName, payload) {
  try {
    const args = ["hook", "--agent", "opencode", "--event", eventName, ...EXTRA_ARGS];
    const res = spawnSync(resolveReviewKitBin(), args, {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 3000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (res.status !== 0 || !res.stdout) return null;
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function extractV2OutputText(result) {
  if (!result) return "";
  if (typeof result.output === "string") return result.output;
  if (result.output && typeof result.output === "object") {
    return [result.output.stdout, result.output.stderr, result.output.output, result.output.text]
      .filter((v) => typeof v === "string" && v)
      .join("\n");
  }
  return typeof result.stdout === "string" ? result.stdout : "";
}

function appendV2Note(event, note) {
  if (!event || !event.result || !note) return;
  try {
    if (typeof event.result.output === "string") {
      event.result = { ...event.result, output: `${event.result.output}\n\n${note}` };
    } else if (event.result.output && typeof event.result.output === "object") {
      const out = event.result.output;
      if (typeof out.stdout === "string") {
        event.result = { ...event.result, output: { ...out, stdout: `${out.stdout}\n\n${note}` } };
      } else if (typeof out.output === "string") {
        event.result = { ...event.result, output: { ...out, output: `${out.output}\n\n${note}` } };
      }
    }
  } catch {
    // fail-open if host freezes event.result
  }
}

async function resolveV2Cwd(ctx, sessionID, workdir) {
  let baseDir = process.cwd();
  if (sessionID && ctx && ctx.session && typeof ctx.session.get === "function") {
    let timer;
    try {
      const session = await Promise.race([
        ctx.session.get({ sessionID }),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1000); }),
      ]);
      const dir = session && session.location && session.location.directory;
      if (typeof dir === "string" && path.isAbsolute(dir)) baseDir = dir;
    } catch {
      // fail-open
    } finally {
      clearTimeout(timer);
    }
  }
  if (typeof workdir === "string" && workdir.trim()) {
    return path.resolve(baseDir, workdir.trim());
  }
  return baseDir;
}

export const ReviewKitOpenCodePlugin = async (ctx) => {
  const pendingReminders = new Map();
  const baseDir = (ctx && (ctx.directory || ctx.worktree)) || process.cwd();
  return {
    "tool.execute.before": async (input, output) => {
      let blockReason = "";
      try {
        const tool = String((input && input.tool) || "").toLowerCase();
        if (!SHELL_TOOLS.has(tool)) return;
        const args = (output && output.args) || {};
        const command = String(args.command || args.cmd || "");
        if (!command) return;
        const res = invokeHook("PreToolUse", {
          session_id: String((input && input.sessionID) || "opencode"),
          cwd: String(args.workdir || args.cwd || baseDir),
          tool_name: tool,
          command,
          call_id: String((input && input.callID) || ""),
        });
        if (!res || !res.message) return;
        if (res.action === "block") {
          blockReason = res.message;
        } else if (input && input.callID) {
          pendingReminders.set(input.callID, res.message);
        }
      } catch {
        // fail-open
      }
      if (blockReason) {
        throw new Error(blockReason);
      }
    },
    "tool.execute.after": async (input, output) => {
      try {
        const tool = String((input && input.tool) || "").toLowerCase();
        if (!SHELL_TOOLS.has(tool)) return;
        const preMsg = input && input.callID ? pendingReminders.get(input.callID) : "";
        if (input && input.callID) pendingReminders.delete(input.callID);
        const args = (input && input.args) || {};
        const command = String(args.command || args.cmd || "");
        const res = invokeHook("PostToolUse", {
          session_id: String((input && input.sessionID) || "opencode"),
          cwd: String(args.workdir || args.cwd || baseDir),
          tool_name: tool,
          command,
          output: String((output && output.output) || ""),
          call_id: String((input && input.callID) || ""),
        });
        const notes = [preMsg, res && res.message].filter(Boolean);
        if (notes.length && output && typeof output.output === "string") {
          output.output = `${output.output}\n\n${notes.join("\n\n")}`;
        }
      } catch {
        // fail-open
      }
    },
  };
};

export default {
  id: "review-kit.hook",
  server: ReviewKitOpenCodePlugin,
  async setup(ctx) {
    if (!ctx || !ctx.tool || typeof ctx.tool.hook !== "function") return;
    const pendingReminders = new Map();
    await ctx.tool.hook("execute.before", async (event) => {
      let blockReason = "";
      try {
        const tool = String((event && event.tool) || "").toLowerCase();
        if (!SHELL_TOOLS.has(tool)) return;
        const command = String((event.input && (event.input.command || event.input.cmd)) || "");
        if (!command) return;
        const sessionID = String(event.sessionID || "opencode-v2");
        const cwd = await resolveV2Cwd(ctx, sessionID, event.input && event.input.workdir);
        const res = invokeHook("PreToolUse", {
          session_id: sessionID,
          cwd,
          tool_name: tool,
          command,
          call_id: String((event && event.id) || ""),
        });
        if (!res || !res.message) return;
        if (res.action === "block") {
          blockReason = res.message;
        } else if (event.id) {
          pendingReminders.set(event.id, res.message);
        }
      } catch {
        // fail-open
      }
      if (blockReason) {
        throw new Error(blockReason);
      }
    });
    await ctx.tool.hook("execute.after", async (event) => {
      try {
        const tool = String((event && event.tool) || "").toLowerCase();
        if (!SHELL_TOOLS.has(tool)) return;
        const preMsg = event.id ? pendingReminders.get(event.id) : "";
        if (event.id) pendingReminders.delete(event.id);
        if (event.status !== "completed") return;
        const outObj = event.result && event.result.output;
        if (outObj && typeof outObj === "object" && outObj.status && outObj.status !== "completed") return;
        const command = String((event.input && (event.input.command || event.input.cmd)) || "");
        if (!command) return;
        const sessionID = String(event.sessionID || "opencode-v2");
        const cwd = await resolveV2Cwd(ctx, sessionID, event.input && event.input.workdir);
        const res = invokeHook("PostToolUse", {
          session_id: sessionID,
          cwd,
          tool_name: tool,
          command,
          output: extractV2OutputText(event.result),
          call_id: String((event && event.id) || ""),
        });
        const notes = [preMsg, res && res.message].filter(Boolean);
        if (notes.length) {
          appendV2Note(event, notes.join("\n\n"));
        }
      } catch {
        // fail-open
      }
    });
  },
};
