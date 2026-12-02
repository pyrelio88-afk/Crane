import "@testing-library/jest-dom/vitest";

if (typeof process !== "undefined" && process.env) {
  process.env.CRANE_NO_TERMINAL ??= "1";
}

if (typeof HTMLDialogElement !== "undefined") {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute("open", "");
      (this as unknown as { open: boolean }).open = true;
    };
  }
  if (!HTMLDialogElement.prototype.show) {
    HTMLDialogElement.prototype.show = function show() {
      this.setAttribute("open", "");
      (this as unknown as { open: boolean }).open = true;
    };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute("open");
      (this as unknown as { open: boolean }).open = false;
      this.dispatchEvent(new Event("close"));
    };
  }
}

if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function scrollIntoView() {};
}


// jsdom has no canvas implementation. Provide a no-op 2D context so code that draws to a canvas (the avatar
// upload crop in features/bot-appearance) can run its path in tests. (The Canvas Bot mark it once served is gone, R1-13.)
if (typeof HTMLCanvasElement !== "undefined") {
  const proto = HTMLCanvasElement.prototype;
  proto.getContext = function getContext(this: HTMLCanvasElement, type: string) {
    if (type !== "2d") return null;
    const noop = () => undefined;
    const ctx = {
      canvas: this,
      clearRect: noop,
      fillRect: noop,
      setTransform: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      closePath: noop,
      fill: noop,
      stroke: noop,
      ellipse: noop,
      arc: noop,
      arcTo: noop,
      quadraticCurveTo: noop,
      bezierCurveTo: noop,
      roundRect: noop,
      save: noop,
      restore: noop,
      translate: noop,
      rotate: noop,
      scale: noop,
      clip: noop,
      setLineDash: noop,
      createRadialGradient: () => ({ addColorStop: noop }),
      createLinearGradient: () => ({ addColorStop: noop }),
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineJoin: "round",
      lineCap: "round",
      globalAlpha: 1,
    };
    return ctx as unknown as CanvasRenderingContext2D;
  } as HTMLCanvasElement["getContext"];
}
