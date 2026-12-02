import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { importDevaMarkdownCard, importRoleCardReport, stripCardSecrets } from "./role.ts";

export interface ConversationRoleCard {
  id: string;
  name: string;
  prompt: string;
  tools: string[];
}

export class RoleCards {
  private file: string;
  private cards = new Map<string, ConversationRoleCard>();

  constructor(home: string) {
    mkdirSync(home, { recursive: true });
    this.file = join(home, "role-cards.json");
    if (!existsSync(this.file)) return;
    const cards = JSON.parse(readFileSync(this.file, "utf8")).cards;
    if (Array.isArray(cards)) for (const card of cards) this.cards.set(card.id, card);
  }

  list() { return [...this.cards.values()].map((card) => structuredClone(card)); }

  find(id: string): ConversationRoleCard | undefined {
    const card = this.cards.get(id);
    return card ? structuredClone(card) : undefined;
  }

  get(id: string) {
    const card = this.cards.get(id);
    if (!card) throw Object.assign(new Error("role card not found"), { status: 404 });
    return structuredClone(card);
  }

  save(input: unknown, id?: string) {
    if (!input || typeof input !== "object") throw Object.assign(new Error("role card required"), { status: 400 });
    const body = input as Record<string, unknown>;
    const source = body.import === undefined ? undefined : typeof body.import === "string"
      ? importDevaMarkdownCard(body.import) : importRoleCardReport(body.import).role;
    const previous = id ? this.get(id) : undefined;
    const name = source?.name ?? body.name ?? previous?.name;
    const prompt = source ? [source.persona, source.examples, source.authorNote].filter(Boolean).join("\n\n") : body.prompt ?? previous?.prompt;
    const tools = source ? (source.tools ?? []).filter((tool) => tool !== "*") : body.tools ?? previous?.tools ?? [];
    if (typeof name !== "string" || !name.trim() || name.length > 120 || typeof prompt !== "string" || !prompt.trim() || prompt.length > 32000
      || !Array.isArray(tools) || tools.length > 100 || tools.some((tool) => typeof tool !== "string" || !/^[\w.:-]{1,128}$/.test(tool))) {
      throw Object.assign(new Error("invalid role card name, prompt or tool list"), { status: 400 });
    }
    const next = stripCardSecrets({ id: id ?? randomUUID(), name: name.trim(), prompt: prompt.trim(), tools: [...new Set<string>(tools)] }).value;
    const updated = new Map(this.cards).set(next.id, next);
    writeJsonAtomic(this.file, { version: 1, cards: [...updated.values()] });
    this.cards = updated;
    return structuredClone(next);
  }

  remove(id: string) {
    this.get(id);
    const updated = new Map(this.cards);
    updated.delete(id);
    writeJsonAtomic(this.file, { version: 1, cards: [...updated.values()] });
    this.cards = updated;
  }
}
