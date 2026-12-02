export function afterVisualExit(element: HTMLElement, onFinish: () => void, subtree = false): () => void {
  const animations = (element.getAnimations?.({ subtree }) ?? []).filter((animation) => {
    const timing = animation.effect?.getComputedTiming();
    return animation.playState !== "finished" && animation.playbackRate !== 0
      && timing && Number.isFinite(Number(timing.endTime));
  });
  if (!animations.length) {
    onFinish();
    return () => {};
  }

  const remaining = Math.max(...animations.map((animation) => {
    const end = Number(animation.effect!.getComputedTiming().endTime);
    const current = Number(animation.currentTime ?? 0);
    return Math.max(0, animation.playbackRate > 0 ? end - current : current) / Math.abs(animation.playbackRate);
  }));
  let active = true;
  const finish = () => {
    if (!active) return;
    cancel();
    onFinish();
  };
  const timer = setTimeout(finish, Math.ceil(remaining) + 50);
  const cancel = () => {
    active = false;
    clearTimeout(timer);
  };
  void Promise.allSettled(animations.map((animation) => animation.finished)).then(finish);
  return cancel;
}
