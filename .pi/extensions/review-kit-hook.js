// managed-by: review-kit-hooks
// Thin fail-open review-kit workflow guard for Pi and Rotom.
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
const SHELL_TOOLS = new Set(["bash", "shell", "terminal", "run_command"]);

function invokeHook(eventName, payload) {
  try {
    const args = ["hook", "--agent", "pi", "--event", eventName, ...EXTRA_ARGS];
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

function contentToText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

export default function reviewKitHook(pi) {
  const sessionId = `pi-${process.pid}-${Date.now()}`;
  const pendingReminders = new Map();
  let settleContinued = 0;

  pi.on("before_agent_start", (event) => {
    if (!event || event.messageType === "user") {
      settleContinued = 0;
    }
  });

  pi.on("tool_call", (event, ctx) => {
    try {
      if (!event || !SHELL_TOOLS.has(String(event.toolName || "").toLowerCase())) return undefined;
      const command = String((event.input && (event.input.command || event.input.cmd)) || "");
      if (!command) return undefined;
      const res = invokeHook("PreToolUse", {
        session_id: sessionId,
        cwd: (ctx && ctx.cwd) || process.cwd(),
        tool_name: event.toolName,
        command,
      });
      if (!res) return undefined;
      if (res.action === "block" && res.message) {
        return { block: true, reason: res.message };
      }
      if (res.action === "remind" && res.message && event.toolCallId) {
        pendingReminders.set(event.toolCallId, res.message);
      }
    } catch {
      // fail-open
    }
    return undefined;
  });

  pi.on("tool_result", (event, ctx) => {
    try {
      if (!event || !SHELL_TOOLS.has(String(event.toolName || "").toLowerCase())) return undefined;
      const preMsg = event.toolCallId ? pendingReminders.get(event.toolCallId) : "";
      if (event.toolCallId) pendingReminders.delete(event.toolCallId);
      const command = String((event.input && (event.input.command || event.input.cmd)) || "");
      const res = invokeHook("PostToolUse", {
        session_id: sessionId,
        cwd: (ctx && ctx.cwd) || process.cwd(),
        tool_name: event.toolName,
        command,
        output: contentToText(event.content),
        is_error: Boolean(event.isError),
      });
      const notes = [preMsg, res && res.message].filter(Boolean);
      if (!notes.length) return undefined;
      const baseContent = Array.isArray(event.content) ? event.content : [];
      return {
        content: [...baseContent, { type: "text", text: "\n" + notes.join("\n\n") }],
      };
    } catch {
      return undefined;
    }
  });

  pi.on("agent_before_settle", (event, ctx) => {
    try {
      if (!event || event.outcome !== "completed") return undefined;
      if (settleContinued > 0) return undefined;
      const res = invokeHook("Stop", {
        session_id: sessionId,
        cwd: (ctx && ctx.cwd) || process.cwd(),
        stop_hook_active: settleContinued > 0,
      });
      if (res && res.action === "block" && res.message) {
        settleContinued += 1;
        return {
          continue: true,
          entries: [
            {
              type: "custom_message",
              customType: "review-kit-hook",
              content: res.message,
              display: true,
            },
          ],
        };
      }
    } catch {
      // fail-open
    }
    return undefined;
  });
}
