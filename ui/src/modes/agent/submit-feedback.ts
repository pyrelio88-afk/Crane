import { ApiError } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";

/** The Code send promise covers both immediate and queued submissions. The source
 * pane can disappear just before OR after a Gone response. Give that outcome a
 * single shell owner instead of trying to promote an unmounting inline alert. */
export function reportCodeSendFailure(problem: unknown, showInline: (message: string) => void) {
  if (problem instanceof ApiError && problem.status === 410) {
    const { language, pushToast } = useAppStore.getState();
    pushToast({
      tone: "error",
      message: language === "en"
        ? "Message not sent. The original conversation was unavailable. Check your conversation list."
        : "消息未发送。原会话已不可用，请核对会话列表。",
    });
    return;
  }
  showInline(problem instanceof Error ? problem.message : "提交失败");
}
