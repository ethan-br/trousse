import type { AdapterId } from "../schema";
import { antigravityAdapter } from "./antigravity";
import { claudeCodeAdapter } from "./claude-code";
import { codexAdapter } from "./codex";
import { cursorAdapter } from "./cursor";
import { opencodeAdapter } from "./opencode";

export * from "./types";
export * from "./discover";
export * from "./installed";
export * from "./claude-code";
export * from "./codex";
export * from "./cursor";
export * from "./opencode";
export * from "./antigravity";

export const ADAPTER_REGISTRY = {
  "claude-code": claudeCodeAdapter,
  codex: codexAdapter,
  cursor: cursorAdapter,
  opencode: opencodeAdapter,
  antigravity: antigravityAdapter,
} satisfies Record<AdapterId, import("./types").HarnessAdapter>;
