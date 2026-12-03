import type { AdapterId } from "../schema";
import { antigravityAdapter } from "./antigravity";
import { claudeCodeAdapter } from "./claude-code";
import { codexAdapter } from "./codex";
import { cursorAdapter } from "./cursor";
import { grokAdapter } from "./grok";
import { opencodeAdapter } from "./opencode";

export * from "./types";
export * from "./discover";
export * from "./installed";
export * from "./claude-code";
export * from "./codex";
export * from "./cursor";
export * from "./grok";
export * from "./opencode";
export * from "./antigravity";

export const ADAPTER_REGISTRY = {
  "claude-code": claudeCodeAdapter,
  codex: codexAdapter,
  cursor: cursorAdapter,
  grok: grokAdapter,
  opencode: opencodeAdapter,
  antigravity: antigravityAdapter,
} satisfies Record<AdapterId, import("./types").HarnessAdapter>;
