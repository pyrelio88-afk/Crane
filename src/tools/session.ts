/**
 * Session bookkeeping tools: todo list and plan submission (Plan mode).
 * Both are read-class (they touch no files) and rely on hooks the engine passes in the tool context.
 */
import type { ToolSpec } from "../types.ts";
import type { Mode, TodoItem, TodoStatus } from "../types/session.ts";

export const MODES: Mode[] = ["plan", "ask", "act"];
export const TODO_STATUSES: TodoStatus[] = ["not_started", "in_progress", "done", "blocked"];

const marks: Record<TodoStatus, string> = { not_started: "[ ]", in_progress: "[→]", done: "[✓]", blocked: "[!]" };
export const renderTodo = (items: TodoItem[]) =>
  items.length ? items.map((t) => `${marks[t.status]} ${t.id}. ${t.text}${t.note ? ` — ${t.note}` : ""}`).join("\n") : "(empty)";

/** Validate a full list or apply updates to the current one. */
export function applyTodo(current: TodoItem[], args: Record<string, unknown>): TodoItem[] {
  const status = (v: unknown, where: string): TodoStatus => {
    if (v === undefined) return "not_started";
    if (!TODO_STATUSES.includes(v as TodoStatus)) throw new Error(`${where}: status must be one of ${TODO_STATUSES.join(", ")}`);
    return v as TodoStatus;
  };
  let next = current.map((t) => ({ ...t }));
  if (args.items !== undefined) {
    if (!Array.isArray(args.items)) throw new Error("items must be an array");
    if (args.items.length > 100) throw new Error("at most 100 todo items");
    const used = new Set<string>();
    next = args.items.map((raw: any, i: number) => {
      if (!raw || typeof raw.text !== "string" || !raw.text.trim()) throw new Error(`item ${i + 1}: text is required`);
      let id = raw.id !== undefined ? String(raw.id) : String(i + 1);
      while (used.has(id)) id = `${id}'`;
      used.add(id);
      const item: TodoItem = { id, text: raw.text.trim().slice(0, 500), status: status(raw.status, `item ${id}`) };
      if (typeof raw.note === "string" && raw.note.trim()) item.note = raw.note.trim().slice(0, 300);
      return item;
    });
  }
  if (args.update !== undefined) {
    if (!Array.isArray(args.update)) throw new Error("update must be an array");
    for (const u of args.update as any[]) {
      const t = next.find((x) => x.id === String(u?.id));
      if (!t) throw new Error(`no todo item with id ${u?.id}`);
      if (u.status !== undefined) t.status = status(u.status, `item ${t.id}`);
      if (typeof u.text === "string" && u.text.trim()) t.text = u.text.trim().slice(0, 500);
      if (typeof u.note === "string") { if (u.note.trim()) t.note = u.note.trim().slice(0, 300); else delete t.note; }
    }
  }
  if (args.items === undefined && args.update === undefined) throw new Error("give items (the full list) or update (changes by id)");
  return next;
}

export const todo: ToolSpec = {
  name: "todo",
  description: "Keep a visible todo list for multi-step work (shown pinned to the user). Pass `items` to set the whole list, or `update` to change items by id. Status: not_started | in_progress | done | blocked. Keep exactly one item in_progress while working.",
  risk: "read",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, status: { type: "string", enum: TODO_STATUSES }, note: { type: "string" } }, required: ["text"] },
      },
      update: {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" }, status: { type: "string", enum: TODO_STATUSES }, text: { type: "string" }, note: { type: "string" } }, required: ["id"] },
      },
    },
  },
  async run(args, ctx) {
    if (!ctx.session) throw new Error("todo is only available inside a session");
    const next = applyTodo(ctx.session.todo(), args);
    ctx.session.setTodo(next);
    return `todo list updated:\n${renderTodo(next)}`;
  },
};

export const exit_plan: ToolSpec = {
  name: "exit_plan",
  description: "Plan mode: submit your plan (markdown, concrete numbered steps, files you will touch, how you will verify). The user approves it before any file is changed or command is run. Outside plan mode this just records the plan.",
  risk: "read",
  parameters: { type: "object", properties: { plan: { type: "string" } }, required: ["plan"] },
  async run(args, ctx) {
    if (!ctx.session) throw new Error("exit_plan is only available inside a session");
    if (typeof args.plan !== "string" || !args.plan.trim()) throw new Error("plan is required");
    const wasPlan = ctx.session.mode() === "plan";
    const a = await ctx.session.submitPlan(args.plan, ctx.callId ?? "");
    if (!wasPlan) return "Plan recorded (not in plan mode, so no approval was needed). Go ahead.";
    if (a.approved)
      return `The user approved the plan. Mode is now ${a.mode ?? "act"}${a.feedback ? `. Their note: ${a.feedback}` : ""}. Carry it out step by step, keep the todo list current, and verify at the end.`;
    return `The user did not approve the plan yet${a.feedback ? `. Feedback: ${a.feedback}` : ""}. Stay in plan mode: investigate further if needed, then call exit_plan again with a revised plan.`;
  },
};

export const skill: ToolSpec = {
  name: "skill",
  description: "Load a skill's full instructions by name (see the Skills list). Optional `file` reads a file inside the skill folder (references/, scripts/…). A skill may restrict which tools you can use for the rest of this turn.",
  risk: "read",
  parameters: { type: "object", properties: { name: { type: "string" }, file: { type: "string" } }, required: ["name"] },
  async run(args, ctx) {
    if (!ctx.skills) throw new Error("no skills are available to this role");
    if (typeof args.name !== "string" || !args.name) throw new Error("name is required");
    return ctx.skills.load(args.name, typeof args.file === "string" && args.file ? args.file : undefined);
  },
};
