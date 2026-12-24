export { DEFAULT_OMOWRIGHT_LOADER, resolveOmowrightLoader } from "../config/runtime-paths";

export interface BrowserConnectionLike {
  readonly cdp: { close(): Promise<void> };
}

export interface AgentTabsLike<P> {
  create(url: string): Promise<{ readonly targetId: string; readonly page: P }>;
  close(id: string): Promise<void>;
  dispose(options: { readonly closeOwned: false }): Promise<void>;
}

export interface TabSdkLike<P> {
  connect(cdpUrl: string): Promise<BrowserConnectionLike>;
  createAgentTabs(connection: BrowserConnectionLike): AgentTabsLike<P>;
}

export interface OwnedTab<P> {
  readonly page: P;
  close(): Promise<void>;
}

/** Single runtime-selected browser SDK loader entry point across all engagement and receipt adapters. */
export async function loadOmowrightSdk<S>(
  loaderPath: string,
  wrap: <T>(work: () => Promise<T>) => Promise<T> = work => work(),
): Promise<S> {
  const loader: { readonly loadOmowright: () => Promise<{ readonly omowright: S }> } = await wrap(() => import(loaderPath));
  return (await wrap(() => loader.loadOmowright())).omowright;
}

/** Opens one SDK-owned tab with guaranteed CDP/tab cleanup on startup failure and on close(). */
export async function openOwnedTab<P>(sdk: TabSdkLike<P>, cdpUrl: string, url = "about:blank"): Promise<OwnedTab<P>> {
  const connection = await sdk.connect(cdpUrl), tabs = sdk.createAgentTabs(connection);
  const release = async (): Promise<void> => {
    try { await tabs.dispose({ closeOwned: false }); }
    finally { await connection.cdp.close(); }
  };
  let owned: { readonly targetId: string; readonly page: P };
  try { owned = await tabs.create(url); }
  catch (error) { await release(); throw error; }
  return {
    page: owned.page,
    async close() {
      try { await tabs.close(owned.targetId); }
      finally { await release(); }
    },
  };
}
