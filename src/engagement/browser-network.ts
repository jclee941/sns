interface NetworkEntry {
  readonly method: string;
  readonly url: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly status: number | null;
  readonly failed: boolean;
}
interface NetworkSnoop {
  waitFor(match: (entry: NetworkEntry) => boolean, options: { readonly timeoutMs: number }): Promise<NetworkEntry>;
  pop(): readonly NetworkEntry[];
  dispose(): void;
}
export interface NetworkPage {
  readonly cdp: {
    send(method: string, params: Readonly<Record<string, unknown>>, sessionId: string): Promise<unknown>;
  };
  resolveSessionId(): Promise<string>;
}
export interface NetworkSdk {
  createNetworkSnoop(page: NetworkPage, options: {
    readonly bodies: false;
    readonly maxEntries: number;
    readonly match: (entry: NetworkEntry) => boolean;
  }): NetworkSnoop;
}

/** Observe only a response on this owned page; never expose request data or headers. */
export async function observeMutation(sdk: NetworkSdk, page: NetworkPage, kind: "follow" | "like" | "repost" | "reply"): Promise<{
  readonly confirmed: Promise<boolean>;
  /** `rejected` is an observed failed/non-2xx response; `unobserved` is no matching response in time (it proves nothing either way). */
  readonly outcome: Promise<"accepted" | "rejected" | "unobserved">;
  [Symbol.dispose](): void;
}> {
  await page.cdp.send("Network.enable", {}, await page.resolveSessionId());
  const snoop = sdk.createNetworkSnoop(page, {
    bodies: false, maxEntries: 1,
    match: entry => {
      const key = Object.keys(entry.requestHeaders).find(name => name.toLowerCase() === "x-fb-friendly-name");
      const operation = key ? entry.requestHeaders[key] : undefined;
      if (entry.method !== "POST" || !/^https:\/\/(?:[a-z0-9-]+\.)*threads\.(?:com|net)\//i.test(entry.url)) return false;
      if (kind === "reply" && /\/api\/v1\/media\/configure_text_only_post\/?(?:\?|$)/.test(entry.url)) return true;
      if (kind === "repost" && /\/(?:text_feed|media)\/(?:\d+\/)?repost\/?(?:\?|$)/.test(entry.url)) return true;
      return typeof operation === "string" && /mutation/i.test(operation) && !/unfollow|unlike|unrepost|delete/i.test(operation) &&
        (kind === "reply" ? /create.*(?:post|media|comment)|(?:post|media|comment).*create|reply/i.test(operation) : operation.toLowerCase().includes(kind));
    },
  });
  const outcome = snoop.waitFor(() => true, { timeoutMs: 15_000 })
    .then((entry): "accepted" | "rejected" =>
      !entry.failed && entry.status !== null && entry.status >= 200 && entry.status < 300 ? "accepted" : "rejected")
    .catch(error => {
      if (!(error instanceof Error)) throw error;
      return "unobserved" as const;
    });
  return {
    confirmed: outcome.then(value => value === "accepted"),
    outcome,
    [Symbol.dispose]() { snoop.pop(); snoop.dispose(); },
  };
}
