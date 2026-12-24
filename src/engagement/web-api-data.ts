import type { BrowserCandidate } from "./browser";
import type { WebDocument as BaseWebDocument, WebPerson, WebPost as BaseWebPost } from "../integrations/threads-web-document";
export {
  canonicalWebPost,
  parseWebDocument,
  webConnection,
  webPerson,
  webPost,
  type WebPerson,
} from "../integrations/threads-web-document";

export type WebPost = Omit<BaseWebPost, "candidate"> & {
  readonly candidate: BrowserCandidate & { readonly evidence: NonNullable<BrowserCandidate["evidence"]> };
};
export type WebDocument = Omit<BaseWebDocument, "posts"> & { readonly posts: readonly WebPost[] };
