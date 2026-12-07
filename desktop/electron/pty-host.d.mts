export interface TerminalLine {
  seq: number;
  stream: "stdout" | "stderr" | "system";
  text: string;
  raw: string;
  links: Array<{ path: string; line: number; col?: number }>;
  ts: number;
}

export interface TerminalSnapshot {
  id: string;
  threadKey: string;
  cwd: string;
  pid: number | null;
  running: boolean;
  exitCode: number | null;
  seq: number;
  lines: TerminalLine[];
}

export interface TerminalSummary {
  id: string;
  threadKey: string;
  cwd: string;
  pid: number | null;
  running: boolean;
  exitCode: number | null;
  seq: number;
}

export class PersistentPtyHost {
  ensure(id: string, opts?: { threadKey?: string; cwd?: string; command?: string; args?: string[] }): TerminalSnapshot;
  runOneShot(threadKey: string, command: string, cwd?: string): TerminalSnapshot;
  write(id: string, data: string): boolean;
  read(id: string, sinceSeq?: number): TerminalSnapshot | null;
  snapshot(id: string): TerminalSnapshot | null;
  subscribe(id: string, fn: (ev: { type: "line"; id: string; line: TerminalLine; running: boolean; exitCode: number | null }) => void): () => void;
  list(threadKey?: string): TerminalSummary[];
  kill(id: string): boolean;
  closeAll(): void;
  discoverListeningPorts(): Promise<Array<{ port: number; pid: number | null; url: string }>>;
}
