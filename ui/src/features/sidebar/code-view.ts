import { useEffect, useRef } from "react";
import { ADD_PROJECT_EVENT, SHOW_CODE_VIEW_EVENT, type CodeListView } from "../../lib/nav-slots.ts";

/** Asks the Code list to show its 已归档 or 延后 view (the shell's filter popover; spec §4: no extra rows in the column). */
export function showCodeView(view: CodeListView) {
  window.dispatchEvent(new CustomEvent(SHOW_CODE_VIEW_EVENT, { detail: { view } }));
}

/** Asks the Code list to open its 添加项目 dialog (the shell's 「+」 menu: the 项目 head is hidden while empty). */
export function requestAddProject() {
  window.dispatchEvent(new CustomEvent(ADD_PROJECT_EVENT));
}

/** The Code list's side: opens the asked view (closing the other one) or its 添加项目 dialog. */
export function useCodeViewRequests(setArchived: (open: boolean) => void, setSnoozed: (open: boolean) => void, addProject?: () => void) {
  const add = useRef(addProject);
  add.current = addProject;
  useEffect(() => {
    const onView = (event: Event) => {
      const view = (event as CustomEvent<{ view?: CodeListView }>).detail?.view;
      setArchived(view === "archived");
      setSnoozed(view === "snoozed");
    };
    const onAdd = () => add.current?.();
    window.addEventListener(SHOW_CODE_VIEW_EVENT, onView);
    window.addEventListener(ADD_PROJECT_EVENT, onAdd);
    return () => { window.removeEventListener(SHOW_CODE_VIEW_EVENT, onView); window.removeEventListener(ADD_PROJECT_EVENT, onAdd); };
  }, [setArchived, setSnoozed]);
}
