export interface NativePageBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativePageState {
  botId: string;
  status: "loading" | "ready" | "error";
  reason?: string;
  /** Recovery the shell can offer with an error. */
  action?: "use-system-proxy" | "signin-recovery" | "google-oauth";
  /** Identity provider that refused the embedded window (with action "signin-recovery"). */
  provider?: string;
  network?: "system" | "direct" | "proxy";
  canGoBack?: boolean;
  canGoForward?: boolean;
  revision?: number;
}

export interface NativeDownloadState {
  botId: string;
  id: string;
  filename: string;
  state: "progressing" | "completed" | "cancelled" | "interrupted";
  receivedBytes?: number;
  totalBytes?: number;
}

/** A page asked for microphone / camera / notifications; the shell answers in its permission bar. */
export interface NativePermissionPrompt {
  botId: string;
  id: string;
  origin?: string;
  permissions?: Array<"microphone" | "camera" | "notifications">;
  /** Present when the prompt was answered (or expired) and should disappear. */
  resolved?: "once" | "always" | "deny";
}

export interface DesktopBotView {
  mount: (payload: { botId: string; bounds: NativePageBounds | null }) => Promise<{
    ok: boolean;
    stale?: boolean;
    reason?: string;
    state?: NativePageState;
  }>;
  setBounds?: (bounds: NativePageBounds, botId: string) => Promise<{ ok: boolean }>;
  hide?: () => Promise<{ ok: boolean }>;
  reload?: (botId: string) => Promise<{ ok: boolean }>;
  history?: (botId: string, direction: "back" | "forward") => Promise<{ ok: boolean }>;
  watchState?: (listener: (state: NativePageState) => void) => () => void;
  watchDownloads?: (listener: (download: NativeDownloadState) => void) => () => void;
  showDownload?: (botId: string, id: string) => Promise<{ ok: boolean }>;
  watchPermissions?: (listener: (prompt: NativePermissionPrompt) => void) => () => void;
  pendingPermissions?: (botId: string) => Promise<NativePermissionPrompt[]>;
  respondPermission?: (id: string, decision: "once" | "always" | "deny") => Promise<{ ok: boolean; decision?: string }>;
  refreshPermissions?: (botId: string) => Promise<{ ok: boolean }>;
  openSignInExternally?: (botId: string) => Promise<{ ok: boolean; reason?: string }>;
  importSession?: (botId: string, value: string) => Promise<{ ok: boolean; imported?: number; skipped?: number; reason?: string }>;
}
