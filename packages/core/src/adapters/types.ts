import type { AdapterId } from "../schema";

export interface AdapterTarget {
  readonly id: string;
  readonly config: string;
  readonly skills: string;
  readonly adapter?: AdapterId;
}

export interface HarnessAdapter {
  readonly id: AdapterId;
  readonly displayName: string;
  defaultPaths(homeDir: string, env?: NodeJS.ProcessEnv): AdapterTarget;
}
