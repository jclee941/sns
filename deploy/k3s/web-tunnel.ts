import { parseArgs } from "node:util";
import { object } from "../../src/engagement/api";

// sns.example.com has its own Cloudflare tunnel, named "sns"; nothing else is published through it. Its connector is
// the sns-cloudflared StatefulSet in namespace sns and its one ingress rule goes to the web Service inside the cluster.
// The tunnel that carries the owner's other hostnames (the "shared" tunnel) is only read here, except for removing
// or restoring its single sns.example.com rule. Its connector and its other rules are never touched.
//
//   status   [--shared ID]                     DNS target, the sns tunnel, and the shared tunnel's rule if any
//   create                                     create the tunnel if it is missing and set its ingress
//   token    -- COMMAND...                     write the connector token to COMMAND's stdin, never to the output
//   switch   --shared ID                       point the CNAME at the sns tunnel; it must point at ID now
//   detach   --shared ID --expect-service URL  remove the hostname's rule from the shared tunnel
//   rollback --shared ID --origin URL          restore that rule, then point the CNAME back at the shared tunnel
//   retarget --from URL                        move the sns tunnel's rule from URL (exactly) to ORIGIN
const HOST = "sns.example.com";
const NAME = "sns";
const ORIGIN = "http://sns-web.sns.svc.cluster.local:8790";
const TUNNEL_ID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type Reason = "arguments" | "credentials" | "provider" | "dns" | "tunnel" | "route" | "changed" | "unhealthy" | "command";
class TunnelError extends Error {
  constructor(readonly reason: Reason, readonly provider?: { readonly httpStatus: number; readonly code: number | null }) {
    super(`SNS tunnel change refused: ${reason}`);
  }
}
type Rule = Record<string, unknown>;
type Config = { readonly version: number; readonly config: Record<string, unknown> & { readonly ingress: readonly Rule[] } };

/** Use via 1Password op_run: credentials stay in the child environment, never in arguments or output. */
async function main() {
  const split = Bun.argv.indexOf("--", 2);
  const command = split === -1 ? [] : Bun.argv.slice(split + 1);
  const { positionals, values } = parseArgs({ args: Bun.argv.slice(2, split === -1 ? undefined : split), allowPositionals: true,
    options: { shared: { type: "string" }, "expect-service": { type: "string" }, origin: { type: "string" }, from: { type: "string" } } });
  const mode = positionals[0] ?? "status";
  const shared = values.shared, expected = values["expect-service"], origin = values.origin, from = values.from;
  const modes: Readonly<Record<string, readonly string[]>> = { status: ["shared"], create: [], token: [], switch: ["shared"],
    detach: ["shared", "expect-service"], rollback: ["shared", "origin"], retarget: ["from"] };
  const allowed = Object.hasOwn(modes, mode) ? modes[mode] : undefined;
  if (positionals.length > 1 || allowed === undefined || Object.keys(values).some(name => !allowed.includes(name)) ||
    mode !== "status" && allowed.some(name => !(name in values)) || (mode === "token") !== (command.length > 0) ||
    shared !== undefined && !TUNNEL_ID.test(shared) || [expected, origin, from].some(url => url !== undefined && !URL.canParse(url))) {
    throw new TunnelError("arguments");
  }
  const account = process.env["CF_ACCOUNT_ID"], zone = process.env["CF_ZONE_ID"], token = process.env["CF_API_TOKEN"];
  const key = process.env["CF_API_KEY"], email = process.env["CF_EMAIL"];
  if (!account || !zone || !/^[a-f0-9]{32}$/.test(account) || !/^[a-f0-9]{32}$/.test(zone)) {
    throw new TunnelError("credentials");
  }
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  else if (key && email) { headers.set("X-Auth-Key", key); headers.set("X-Auth-Email", email); }
  else throw new TunnelError("credentials");
  async function request(path: string, method = "GET", body?: unknown): Promise<unknown> {
    let data: unknown;
    try {
      const response = await fetch(`https://api.cloudflare.com/client/v4/${path}`, {
        method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error", signal: AbortSignal.timeout(30_000),
      });
      data = await response.json();
      if (!response.ok || !object(data) || data.success !== true) {
        const first = object(data) && Array.isArray(data.errors) ? data.errors[0] : null;
        throw new TunnelError("provider", { httpStatus: response.status,
          code: object(first) && typeof first.code === "number" ? first.code : null });
      }
    } catch (error) {
      if (error instanceof TunnelError) throw error;
      if (error instanceof Error) throw new TunnelError("provider");
      throw error;
    }
    return object(data) ? data.result : null;
  }
  const tunnels = `accounts/${account}/cfd_tunnel`;
  /** The hostname's single CNAME and the tunnel it names. */
  async function record() {
    const dns = await request(`zones/${zone}/dns_records?name=${HOST}&type=CNAME`);
    const entry: unknown = Array.isArray(dns) && dns.length === 1 ? dns[0] : null;
    if (!object(entry) || typeof entry.id !== "string" || typeof entry.content !== "string") throw new TunnelError("dns");
    const tunnel = /^([a-f0-9-]{36})\.cfargotunnel\.com\.?$/.exec(entry.content)?.[1];
    if (!tunnel || !TUNNEL_ID.test(tunnel)) throw new TunnelError("dns");
    return { id: entry.id, tunnel };
  }
  async function point(recordId: string, tunnel: string, name: string) {
    const content = `${tunnel}.cfargotunnel.com`;
    const applied = await request(`zones/${zone}/dns_records/${recordId}`, "PATCH",
      { content, comment: `sns Threads OAuth callback (tunnel ${name})` });
    if (!object(applied) || applied.content !== content || applied.proxied !== true) throw new TunnelError("provider");
  }
  /** The live tunnel named "sns", or null. Two would be ambiguous. */
  async function own() {
    const list = await request(`${tunnels}?name=${NAME}&is_deleted=false`);
    if (!Array.isArray(list)) throw new TunnelError("tunnel");
    const named = list.filter((entry: unknown) => object(entry) && entry.name === NAME);
    if (named.length > 1) throw new TunnelError("tunnel");
    const entry: unknown = named[0];
    if (entry === undefined) return null;
    if (!object(entry) || typeof entry.id !== "string" || !TUNNEL_ID.test(entry.id)) throw new TunnelError("tunnel");
    return { id: entry.id, status: typeof entry.status === "string" ? entry.status : "unknown",
      connections: Array.isArray(entry.connections) ? entry.connections.length : 0 };
  }
  async function configuration(tunnel: string): Promise<Config> {
    const current = await request(`${tunnels}/${tunnel}/configurations`);
    if (!object(current) || typeof current.version !== "number" || !Number.isSafeInteger(current.version) ||
      !object(current.config) || !Array.isArray(current.config.ingress) || !current.config.ingress.every(object)) {
      throw new TunnelError("route");
    }
    return { version: current.version, config: { ...current.config, ingress: current.config.ingress } };
  }
  async function replace(tunnel: string, before: Config, ingress: readonly Rule[]) {
    // The remote configuration has no compare-and-swap: read it again and refuse if anything moved meanwhile.
    const fresh = await configuration(tunnel);
    if (fresh.version !== before.version || !Bun.deepEquals(fresh.config, before.config)) throw new TunnelError("changed");
    const next = { ...before.config, ingress };
    const applied = await request(`${tunnels}/${tunnel}/configurations`, "PUT", { config: next });
    if (!object(applied) || !Bun.deepEquals(applied.config, next)) throw new TunnelError("provider");
    return typeof applied.version === "number" ? applied.version : null;
  }
  const rules = (config: Config) => config.config.ingress.filter(rule => rule.hostname === HOST);
  const serves = (ingress: readonly Rule[]) => ingress.length === 2 && ingress[0]?.hostname === HOST &&
    ingress[0].service === ORIGIN && ingress[1]?.hostname === undefined && ingress[1]?.service === "http_status:404";
  const print = (result: Record<string, unknown>) => console.log(JSON.stringify(result));

  if (mode === "status") {
    const [dns, tunnel] = [await record(), await own()];
    const other = shared ?? (dns.tunnel === tunnel?.id ? undefined : dns.tunnel);
    const mine = tunnel === null ? null : await configuration(tunnel.id).catch(() => null);
    const theirs = other === undefined ? undefined : rules(await configuration(other));
    print({ status: tunnel !== null && dns.tunnel === tunnel.id ? "on_sns_tunnel" : "on_shared_tunnel", hostname: HOST,
      dnsTunnel: dns.tunnel, tunnel: tunnel === null ? null : { ...tunnel, service: mine === null ? null : rules(mine)[0]?.service ?? null },
      ...(other === undefined ? {} : { shared: { tunnel: other, service: theirs?.[0]?.service ?? null } }) });
    return;
  }
  if (mode === "create") {
    let tunnel = await own(), created = false, configured = false;
    if (tunnel === null) {
      // The response carries the connector token; only the identifier is used and nothing of it is printed.
      const made = await request(tunnels, "POST", { name: NAME, config_src: "cloudflare" });
      if (!object(made) || typeof made.id !== "string" || !TUNNEL_ID.test(made.id)) throw new TunnelError("provider");
      tunnel = { id: made.id, status: "inactive", connections: 0 };
      created = true;
    }
    const current = created ? null : await request(`${tunnels}/${tunnel.id}/configurations`);
    const ingress: unknown = object(current) && object(current.config) ? current.config.ingress : undefined;
    if (!Array.isArray(ingress) || ingress.length === 0) {
      const wanted = [{ hostname: HOST, service: ORIGIN }, { service: "http_status:404" }];
      const applied = await request(`${tunnels}/${tunnel.id}/configurations`, "PUT", { config: { ingress: wanted } });
      if (!object(applied) || !object(applied.config) || !Array.isArray(applied.config.ingress) ||
        !applied.config.ingress.every(object) || !serves(applied.config.ingress)) throw new TunnelError("provider");
      configured = true;
    } else if (!ingress.every(object) || !serves(ingress)) throw new TunnelError("changed");
    print({ status: "tunnel_ready", tunnel: tunnel.id, created, configured, hostname: HOST, service: ORIGIN });
    return;
  }
  const tunnel = await own();
  if (tunnel === null) throw new TunnelError("tunnel");
  if (mode === "token") {
    const secret = await request(`${tunnels}/${tunnel.id}/token`);
    if (typeof secret !== "string" || secret.length < 32) throw new TunnelError("provider");
    const child = Bun.spawn(command, { stdin: new Blob([secret]), stdout: "inherit", stderr: "inherit" });
    if (await child.exited !== 0) throw new TunnelError("command");
    print({ status: "token_delivered", tunnel: tunnel.id });
    return;
  }
  if (mode === "retarget") {
    const before = await configuration(tunnel.id), ingress = before.config.ingress;
    if (serves(ingress)) return print({ status: "already_retargeted", tunnel: tunnel.id, hostname: HOST, service: ORIGIN });
    // Only the exact single-rule shape this script created moves; anything else was changed by someone else.
    if (from === ORIGIN || ingress.length !== 2 || ingress[0]?.hostname !== HOST || ingress[0].service !== from ||
      ingress[1]?.hostname !== undefined || ingress[1]?.service !== "http_status:404") throw new TunnelError("changed");
    const version = await replace(tunnel.id, before, [{ ...ingress[0], service: ORIGIN }, ingress[1]]);
    return print({ status: "retargeted", tunnel: tunnel.id, hostname: HOST, from, service: ORIGIN, version });
  }
  if (shared === undefined || shared === tunnel.id) throw new TunnelError("arguments");
  const dns = await record();
  if (mode === "switch") {
    if (dns.tunnel === tunnel.id) return print({ status: "already_on_sns_tunnel", hostname: HOST, tunnel: tunnel.id });
    if (dns.tunnel !== shared) throw new TunnelError("changed");
    // Never point the hostname at a tunnel that has no rule for it or no connector.
    if (!serves((await configuration(tunnel.id)).config.ingress)) throw new TunnelError("route");
    if (tunnel.status !== "healthy" || tunnel.connections === 0) throw new TunnelError("unhealthy");
    await point(dns.id, tunnel.id, NAME);
    print({ status: "dns_switched", hostname: HOST, from: shared, to: tunnel.id });
    return;
  }
  const current = await configuration(shared), matches = rules(current);
  if (mode === "detach") {
    // The rule is removed only once nothing public uses it any more.
    if (dns.tunnel !== tunnel.id) throw new TunnelError("dns");
    if (matches.length === 0) return print({ status: "already_detached", hostname: HOST, shared });
    if (matches.length !== 1 || matches[0]?.service !== expected) throw new TunnelError("changed");
    const version = await replace(shared, current, current.config.ingress.filter(rule => rule.hostname !== HOST));
    print({ status: "shared_rule_removed", hostname: HOST, shared, removed: matches[0],
      ingressCount: current.config.ingress.length - 1, version });
    return;
  }
  // rollback: the rule first, so that the hostname never points at a tunnel without one.
  if (matches.length > 1 || matches.length === 1 && matches[0]?.service !== origin) throw new TunnelError("changed");
  let ruleAdded = false, dnsRestored = false;
  if (matches.length === 0) {
    const last = current.config.ingress.at(-1);
    if (last === undefined || last.hostname !== undefined) throw new TunnelError("route");
    await replace(shared, current, [...current.config.ingress.slice(0, -1), { service: origin, hostname: HOST }, last]);
    ruleAdded = true;
  }
  if (dns.tunnel !== shared) {
    if (dns.tunnel !== tunnel.id) throw new TunnelError("changed");
    const target = await request(`${tunnels}/${shared}`);
    if (!object(target) || typeof target.name !== "string") throw new TunnelError("tunnel");
    await point(dns.id, shared, target.name);
    dnsRestored = true;
  }
  print({ status: "rolled_back", hostname: HOST, shared, service: origin, ruleAdded, dnsRestored });
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    if (!(error instanceof TunnelError)) throw error;
    console.log(JSON.stringify({ status: "refused", reason: error.reason,
      ...(error.provider === undefined ? {} : { provider: error.provider }) }));
    process.exitCode = 1;
  }
}
