/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
export interface OriginalPostReceipt {
  readonly id: string;
  readonly permalink: string;
}
export interface OriginalPostCheck {
  readonly owner: string;
  readonly text: string;
  readonly attemptedAt: number;
  readonly permalink?: string;
  readonly wait: boolean;
}

/** Only the owned account's standalone composer, never a reply or quoted post. */
export function inspectStandaloneComposer(input: {
  readonly owner: string;
  readonly text: string;
  readonly phase: "open" | "ready" | "submit";
}): boolean {
  const visible = (el: Element): el is HTMLElement => el instanceof HTMLElement && el.getClientRects().length > 0;
  const owners = new Set([...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')]
    .flatMap(a => { const name = /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]; return name ? [name.toLowerCase()] : []; }));
  if (owners.size !== 1 || !owners.has(input.owner) || location.pathname.replace(/\/$/, "") !== `/@${input.owner}`) return false;
  const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
  if (input.phase === "open") {
    if (dialogs.length) return false;
    const navigation = document.querySelector('nav,[role="navigation"]');
    if (!navigation) return false;
    const buttons = [...navigation.querySelectorAll('button,[role="button"]')].filter(visible)
      .filter(button => /^(New thread|새 스레드|새로운 스레드)$/.test(button.textContent?.trim() ?? ""));
    if (buttons.length !== 1 || !buttons[0]) return false;
    buttons[0].click();
    return true;
  }
  const dialog = dialogs.length === 1 ? dialogs[0] : undefined;
  if (!dialog || !/New thread|새 스레드|새로운 스레드/.test(dialog.textContent ?? "") ||
    dialog.querySelector('a[href*="/post/"],video')) return false;
  const editors = [...dialog.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible);
  const editor = editors.length === 1 ? editors[0] : undefined;
  if (!editor) return false;
  switch (input.phase) {
    case "ready": return !editor.textContent?.trim();
    case "submit": {
      if (!input.text.trim() || editor.textContent !== input.text) return false;
      const buttons = [...dialog.querySelectorAll('button,[role="button"]')].filter(visible)
        .filter(button => /^(Post|게시)$/.test(button.textContent?.trim() ?? "") &&
          button.getAttribute("aria-disabled") !== "true" && !button.hasAttribute("disabled"));
      if (buttons.length !== 1 || !buttons[0]) return false;
      buttons[0].click();
      return true;
    }
    default: { const impossible: never = input.phase; throw new TypeError(`Unexpected composer phase: ${typeof impossible}`); }
  }
}

/** A fresh original with a numeric provider ID is proof; optimistic text is not. */
export function observePublishedOriginal(input: OriginalPostCheck): Promise<OriginalPostReceipt | null> {
  const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const find = (): OriginalPostReceipt | null => {
    const expectedPath = input.permalink ? new URL(input.permalink).pathname : `/@${input.owner}`;
    if (location.pathname.replace(/\/$/, "") !== expectedPath) return null;
    const owners = new Set([...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')]
      .flatMap(a => { const name = /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]; return name ? [name.toLowerCase()] : []; }));
    if (owners.size !== 1 || !owners.has(input.owner)) return null;
    const found = new Map<string, OriginalPostReceipt>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(visit); return; }
      if (!record(value)) return;
      const user = value["user"], caption = value["caption"], info = value["text_post_app_info"];
      const share = record(info) ? info["share_info"] : null;
      if (record(user) && user["username"] === input.owner && record(caption) && caption["text"] === input.text &&
        typeof value["fbid"] === "string" && /^[1-9]\d{0,63}$/.test(value["fbid"]) &&
        typeof value["code"] === "string" && /^[\w-]+$/.test(value["code"]) &&
        typeof value["taken_at"] === "number" && value["taken_at"] * 1000 >= input.attemptedAt - 1000 &&
        value["media_type"] === 19 && record(info) && info["is_reply"] === false && info["reply_to_author"] === null &&
        record(share) && share["reposted_post"] === null && share["quoted_post"] === null && share["quoted_attachment_post"] === null) {
        const permalink = `https://www.threads.com/@${input.owner}/post/${value["code"]}`;
        if (!input.permalink || permalink === input.permalink) found.set(value["fbid"], { id: value["fbid"], permalink });
      }
      Object.values(value).filter(item => typeof item === "object" && item !== null).forEach(visit);
    };
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      if (!script.textContent?.includes(input.owner)) continue;
      try { const value: unknown = JSON.parse(script.textContent); visit(value); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    return found.size === 1 ? [...found.values()][0] ?? null : null;
  };
  if (!input.wait) return Promise.resolve(find());
  return new Promise(resolve => {
    const finish = (receipt: OriginalPostReceipt | null) => { observer.disconnect(); clearTimeout(timer); resolve(receipt); };
    const inspect = () => { const receipt = find(); if (receipt) finish(receipt); };
    const observer = new MutationObserver(inspect);
    const timer = setTimeout(() => finish(null), 15_000);
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    inspect();
  });
}
