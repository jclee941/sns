import type { BrowserIdentityFactory } from "../engagement/browser-api";
import type { PhotoPublishOptions } from "../engagement/browser-photo";
import type { PhotoOutcome, ScenePhoto } from "../integrations/image-gen";
import type { CaptionWriter, InviteScene, PostGate } from "./invitation-photo";
import type { AutoAccount } from "./autonomous-photo-state";
import type { createNormalPostStore } from "./normal-posts";

export interface AutoPaths {
  readonly envPath: string;
  readonly dataDir: string;
  readonly cdpUrl: string;
}
export interface AutoChannel {
  prepare(): Promise<void>;
  submit(attemptedAt: number): Promise<unknown>;
  close(): Promise<void>;
}
/** Only external services and the clock are ports. State, locking, byte verification and staging use the real filesystem. */
export interface AutonomousPhotoPorts {
  readonly transport?: "browser" | "web-api";
  readonly environment: (path: string) => Promise<Readonly<Record<string, string>>>;
  readonly processEnv: Readonly<Record<string, string | undefined>>;
  readonly paths: AutoPaths;
  readonly now: () => number;
  readonly identity: BrowserIdentityFactory;
  readonly photo: (options: PhotoPublishOptions) => Promise<AutoChannel>;
  readonly render: (scene: InviteScene, env: Readonly<Record<string, string>>) => Promise<PhotoOutcome<ScenePhoto>>;
  readonly caption: CaptionWriter;
}
export interface AutoRuntime {
  readonly paths: AutoPaths;
  readonly env: Readonly<Record<string, string>>;
  readonly account: AutoAccount;
  readonly loaderPath: string;
}
export type AutoOutcome =
  | { readonly status: "planned"; readonly sourceId: string | null; readonly draftId: string | null; readonly generate: boolean }
  | { readonly status: "published"; readonly draftId: string; readonly id: string; readonly permalink: string; readonly publishedAt: string }
  | { readonly status: "no_action"; readonly reason: PostGate }
  | { readonly status: "unresolved" | "uncertain"; readonly draftId: string }
  | { readonly status: "paused" | "refused" | "error" | "blocked"; readonly reason: string }
  | { readonly status: "wait"; readonly retryAt: number }
  | { readonly status: "generation_failed"; readonly stage: string; readonly reason: string }
  | { readonly status: "busy" };
export interface AutoResult { readonly code: 0 | 1; readonly value: AutoOutcome | { readonly status: "status"; readonly plan: AutoOutcome } }
export interface AutoSession {
  readonly runtime: AutoRuntime;
  readonly store: ReturnType<typeof createNormalPostStore>;
  readonly ports: AutonomousPhotoPorts;
}
