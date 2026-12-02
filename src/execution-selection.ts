export interface PoolExecutionSelection {
  kind: "pool";
  providerId: string;
  accountId?: string;
  model: string;
}

export interface CliExecutionSelection {
  kind: "cli";
  providerInstanceId: string;
  model?: string;
}

export type ExecutionSelection = PoolExecutionSelection | CliExecutionSelection;

export function parseExecutionSelection(value: unknown): ExecutionSelection | null {
  if (value === null) return null;
  const invalid = () => { throw Object.assign(new Error("invalid execution selection"), { status: 400 }); };
  if (!value || typeof value !== "object") return invalid();
  const { kind, providerId, accountId, providerInstanceId, model } = value as Record<string, unknown>;
  const part = (input: unknown, max: number) =>
    typeof input === "string" && input.trim() && input.length <= max && !/[\u0000-\u001f]/.test(input)
      ? input.trim() : undefined;
  const selectionModel = part(model, 256);
  if (kind === "cli") {
    const instance = part(providerInstanceId, 256);
    if (!instance || (model !== undefined && !selectionModel)) return invalid();
    return { kind, providerInstanceId: instance, ...(selectionModel ? { model: selectionModel } : {}) };
  }
  const provider = part(providerId, 128);
  const account = part(accountId, 256);
  if (kind !== "pool" || !provider || !selectionModel || selectionModel.startsWith("group/") || (accountId !== undefined && !account)) return invalid();
  return { kind, providerId: provider, ...(account ? { accountId: account } : {}), model: selectionModel };
}
