/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
export type PhotoCheck = {
  readonly owner: string;
  readonly browserUserId: string;
  readonly text: string;
  readonly imageSha256: string;
};
declare global {
  interface Window {
    __oneoffPhoto?: {
      readonly ready: Promise<boolean>;
      readonly cancel: () => void;
      hash: string | null;
      decoded: boolean;
      file: File | null;
      preview: { readonly node: HTMLImageElement; readonly src: string } | null;
    };
  }
}

/** Only public profile JSON is inspected; never cookies, form values, or credentials. */
export function verifyPhotoOwner(input: PhotoCheck): boolean {
  if (location.origin !== "https://www.threads.com" || location.search || location.hash ||
    location.pathname.replace(/\/$/, "") !== `/@${input.owner}`) return false;
  const owners = new Set([...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')]
    .map(a => /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase()));
  if (owners.size !== 1 || !owners.has(input.owner)) return false;
  const ids = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (typeof value !== "object" || value === null) return;
    if ("username" in value && value.username === input.owner) {
      for (const key of ["pk", "id"]) {
        const id: unknown = Reflect.get(value, key);
        if (typeof id === "string" && /^[1-9]\d{0,63}$/.test(id)) ids.add(id);
      }
    }
    Object.values(value).filter(item => typeof item === "object" && item !== null).forEach(visit);
  };
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    if (!script.textContent?.includes(input.owner)) continue;
    try { const value: unknown = JSON.parse(script.textContent); visit(value); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return ids.size === 1 && ids.has(input.browserUserId);
}

/** Register before setInputFiles. Observe the real File, not a fabricated upload label. */
export function armPhotoAttachment(input: PhotoCheck): void {
  window.__oneoffPhoto?.cancel();
  let settle: (value: boolean) => void = () => {};
  const ready = new Promise<boolean>(resolve => { settle = resolve; });
  let finished = false;
  const finish = (result: boolean) => {
    if (finished) return;
    finished = true;
    observer.disconnect();
    for (const event of ["change", "input", "load", "error"]) document.removeEventListener(event, inspect, true);
    clearTimeout(timer);
    settle(result);
  };
  let verifying = false;
  const loadedPreview = (): HTMLImageElement | undefined => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(el => el.getClientRects().length > 0);
    const dialog = dialogs.length === 1 ? dialogs[0] : undefined;
    const previews = dialog ? [...dialog.querySelectorAll('img[src^="blob:"],img[src^="data:image/"]')]
      .filter(el => el.getClientRects().length > 0) : [];
    const preview = previews.length === 1 ? previews[0] : undefined;
    return preview instanceof HTMLImageElement && preview.complete && preview.naturalWidth > 0 &&
      !dialog?.querySelector('video,[role="progressbar"],[aria-busy="true"]') ? preview : undefined;
  };
  /** Bind the exact loaded preview node and source to the approved bytes; a cleared FileList is then expected. */
  const bindPreview = async (state: NonNullable<Window["__oneoffPhoto"]>, node: HTMLImageElement, src: string) => {
    try {
      const digest = await crypto.subtle.digest("SHA-256", await (await fetch(src)).arrayBuffer());
      const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
      if (hash !== input.imageSha256) { finish(false); return; }
      if (loadedPreview() === node && node.src === src) { state.preview = { node, src }; finish(true); }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      finish(false);
    } finally {
      verifying = false;
      if (!finished) inspect();
    }
  };
  const inspect = () => {
    const state = window.__oneoffPhoto;
    if (finished || verifying || !state || !state.decoded || state.hash !== input.imageSha256) return;
    const preview = loadedPreview();
    if (!preview) return;
    if (preview.src.length > 8_000_000) { finish(false); return; }
    verifying = true;
    void bindPreview(state, preview, preview.src);
  };
  const observer = new MutationObserver(inspect);
  const timer = setTimeout(() => finish(false), 15_000);
  window.__oneoffPhoto = { ready, cancel: () => finish(false), hash: null, decoded: false, file: null, preview: null };
  const capture = async (event: Event): Promise<void> => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.type !== "file" || !target.closest('[role="dialog"]')) return;
    const file = target.files?.length === 1 ? target.files[0] : undefined;
    if (!file || !["image/jpeg", "image/png"].includes(file.type)) { finish(false); return; }
    try {
      const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
      const bitmap = await createImageBitmap(file);
      const decoded = bitmap.width > 0 && bitmap.height > 0;
      bitmap.close();
      const state = window.__oneoffPhoto;
      if (state) { state.hash = hash; state.decoded = decoded; state.file = file; }
      if (hash !== input.imageSha256 || !decoded) finish(false);
      else inspect();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      finish(false);
    }
  };
  document.addEventListener("change", event => { void capture(event); }, { once: true, capture: true });
  for (const event of ["change", "input", "load", "error"]) document.addEventListener(event, inspect, true);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
}

/** Atomic photo and account guard plus exactly one standalone submit. */
export function submitPhoto(input: PhotoCheck): boolean {
  const state = window.__oneoffPhoto;
  if (!state?.decoded || state.hash !== input.imageSha256 || location.origin !== "https://www.threads.com" || location.search || location.hash ||
    location.pathname.replace(/\/$/, "") !== `/@${input.owner}`) return false;
  const owners = new Set([...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')]
    .map(a => /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase()));
  if (owners.size !== 1 || !owners.has(input.owner)) return false;
  const visible = (el: Element): el is HTMLElement => el instanceof HTMLElement && el.getClientRects().length > 0;
  const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
  const dialog = dialogs.length === 1 ? dialogs[0] : undefined;
  if (!dialog || !/New thread|새 스레드|새로운 스레드/.test(dialog.textContent ?? "") ||
    dialog.querySelector('a[href*="/post/"],video,[role="progressbar"],[aria-busy="true"]')) return false;
  const editors = [...dialog.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible);
  if (editors.length !== 1 || editors[0]?.textContent !== input.text) return false;
  const previews = [...dialog.querySelectorAll('img[src^="blob:"],img[src^="data:image/"]')].filter(visible);
  const preview = previews.length === 1 ? previews[0] : undefined;
  if (!(preview instanceof HTMLImageElement) || !preview.complete || !preview.naturalWidth) return false;
  const bound = state.preview;
  if (!bound || preview !== bound.node || preview.src !== bound.src) return false;
  // Threads clears input.files after upload; the hash-bound preview owns the selection then.
  const files = [...dialog.querySelectorAll('input[type="file"]')];
  const selected = files.length === 1 && files[0] instanceof HTMLInputElement ? files[0].files : null;
  if (!selected || selected.length > 1 || (selected.length === 1 && selected[0] !== state.file)) return false;
  const buttons = [...dialog.querySelectorAll('button,[role="button"]')].filter(visible)
    .filter(button => /^(Post|게시)$/.test(button.textContent?.trim() ?? "") &&
      button.getAttribute("aria-disabled") !== "true" && !button.hasAttribute("disabled"));
  if (buttons.length !== 1 || !buttons[0]) return false;
  buttons[0].click();
  return true;
}
