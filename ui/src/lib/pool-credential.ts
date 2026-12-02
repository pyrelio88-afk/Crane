/**
 * Pool credential state as the core reports it (`/api/pool`): `credential` on a key is present | missing | locked,
 * on a plugin (OAuth) account the same. Locked means the saved credentials cannot be decrypted on this machine
 * (another machine or OS account); a plugin account whose credentials are gone also has to sign in again.
 */
export const REAUTH_LABEL = "需重新登录";
export const REAUTH_TITLE = "保存的凭证在本机无法使用（可能来自另一台机器或另一个系统账号），请重新登录或重新填写 Key";

type Entry = { credential?: unknown; plugin?: unknown };

const list = (value: unknown): Entry[] =>
  Array.isArray(value) ? value.filter((x): x is Entry => Boolean(x && typeof x === "object")) : [];

export function keyNeedsReauth(key: Entry): boolean {
  return key.credential === "locked";
}

export function providerNeedsReauth(prov: { keys?: unknown; accounts?: unknown }): boolean {
  return list(prov.keys).some(keyNeedsReauth)
    || list(prov.accounts).some((a) => a.credential === "locked" || (Boolean(a.plugin) && a.credential === "missing"));
}

export const PROXY_LOST_LABEL = "需重新填写代理";
export const PROXY_LOST_TITLE = "已配置的专属代理在本机无法读取（凭证库已锁定或已重置），该渠道的账号不会直连，请重新填写代理";

/** The provider has dedicated proxies configured, but their URLs cannot be read here (`/api/pool` proxyCredential). */
export function providerProxyLost(prov: { proxyCredential?: unknown }): boolean {
  return prov.proxyCredential === "locked" || prov.proxyCredential === "missing";
}
