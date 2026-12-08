/**
 * Where a role's credentials come from, as a view the UI can show. Each role is its own agent: it signs in through
 * an official CLI with its own profile folder, the shared pool, providers it owns, or accounts written into the role.
 * Pure and secret-free: provider ids, counts and a local folder path only, never a key, token, header value or proxy.
 */
import type { RoleConfig } from "./types.ts";

export type CredentialSource = "external" | "shared" | "own" | "provider" | "inline";

export interface CredentialsView {
  source: CredentialSource;
  /** Provider ids this role is bound to in the key pool ("*" = the whole shared pool). */
  providers: string[];
  /** Of those, the providers whose owner is this role. */
  ownProviders: string[];
  /** Enabled accounts (across the bound providers, or all shared providers for "*") reserved for this role with `only`. */
  roleOnlyAccounts: number;
  /** True when the role can fall back to providers other roles also use (it is bound to the shared pool "*"). */
  standIn: boolean;
  /** External CLI runtime: the role's own sign-in folder, when set. A local path, never exported in role cards. */
  profileDir?: string;
  /** External CLI runtime: catalog id of the agent (codex, claude-code …). */
  agent?: string;
}

interface ProviderLike { id: string; owner?: string; enabled?: boolean; noStandIn?: boolean; purpose?: "code" | "bot"; accounts?: { only?: string; enabled?: boolean }[] }

export function credentialsView(role: Pick<RoleConfig, "id" | "runtime"> & { poolBindings?: string[] }, providers: ProviderLike[] = []): CredentialsView {
  const rt = role.runtime;
  const bindings = [...new Set((role.poolBindings ?? []).filter((x): x is string => typeof x === "string" && x.length > 0))];
  const all = Array.isArray(providers) ? providers.filter((p) => p && typeof p.id === "string") : [];
  const bound = bindings.includes("*")
    // the shared pool "*" skips providers marked noStandIn (the same rule the pool applies), unless bound by name
    ? all.filter((p) => !p.owner || p.owner === role.id).filter((p) => bindings.includes(p.id) || (!p.owner && !p.noStandIn && p.purpose !== "bot"))
    : all.filter((p) => bindings.includes(p.id));
  const ownProviders = all.filter((p) => p.owner === role.id && bindings.includes(p.id)).map((p) => p.id);
  const roleOnlyAccounts = bound.reduce((n, p) => n + (p.accounts ?? []).filter((a) => a && a.only === role.id && a.enabled !== false).length, 0);
  const standIn = bindings.includes("*");
  if (rt && typeof rt === "object" && rt.kind === "external") {
    return { source: "external", providers: bindings, ownProviders, roleOnlyAccounts, standIn, agent: rt.agent, ...(rt.profileDir ? { profileDir: rt.profileDir } : {}) };
  }
  const named = bindings.filter((b) => b !== "*");
  let source: CredentialSource;
  if (!bindings.length) source = "inline";
  else if (!named.length) source = "shared";
  else if (ownProviders.length === named.length) source = "own";
  else source = "provider";
  return { source, providers: bindings, ownProviders, roleOnlyAccounts, standIn };
}
