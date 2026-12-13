import { useCallback, useEffect, useRef, useState } from "react";

export type VoiceCaretState =
  | "idle" | "checking" | "downloadable" | "downloading" | "installing" | "ready"
  | "waking" | "listening" | "thinking" | "preview" | "partial"
  | "unsupported" | "unavailable" | "setup-error" | "service-blocked"
  | "mic-blocked" | "mic-lost" | "nothing-heard" | "recognition-error";

export interface UseVoiceCaretOptions {
  onCommitTranscript: (segment: string) => void;
  lang?: string;
  silenceTimeoutMs?: number;
  nothingHeardTimeoutMs?: number;
  errorResetMs?: number;
}

interface Recognition {
  processLocally: boolean;
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onaudiostart: (() => void) | null;
  onspeechstart: (() => void) | null;
  onresult: ((event: { results: ArrayLike<{ isFinal: boolean; 0?: { transcript?: string } }> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type Options = { langs: string[]; processLocally: true; quality: "dictation" };
interface SpeechRecognitionCtor {
  new (): Recognition;
  available(options: Options): Promise<string>;
  install(options: Options): Promise<boolean>;
}

// The presence of an old browser recognizer says nothing about where audio goes.
// Never use an expando on a legacy instance as evidence of local processing.
export function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined" || window.isSecureContext !== true) return null;
  const win = window as unknown as Record<string, SpeechRecognitionCtor | undefined>;
  const ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
  return typeof ctor === "function" && typeof ctor.available === "function" && typeof ctor.install === "function"
    && ctor.prototype && "processLocally" in ctor.prototype ? ctor : null;
}

/** Normalize and append a recognized speech segment onto existing draft text. */
export function appendVoiceSegment(current: string, segment: string): string {
  const cleaned = segment.replace(/\s+/g, " ").trim();
  if (!cleaned) return current;
  if (!current) return cleaned;
  if (/\s$/.test(current)) return `${current}${cleaned}`;
  if (/[A-Za-z0-9.,!?;:]$/.test(current) && /^[A-Za-z0-9]/.test(cleaned)) {
    return `${current} ${cleaned}`;
  }
  return `${current}${cleaned}`;
}

export function isVoiceCaretActiveState(state: VoiceCaretState): boolean {
  return state === "waking" || state === "listening" || state === "thinking";
}

function messageFor(code?: string): VoiceCaretState {
  switch (code) {
    case "not-allowed": case "NotAllowedError": return "mic-blocked";
    case "service-not-allowed": case "SecurityError": return "service-blocked";
    case "language-not-supported": return "unavailable";
    case "audio-capture": case "NotFoundError": return "mic-lost";
    case "no-speech": return "nothing-heard";
    default: return "recognition-error";
  }
}

const exceptionName = (e: unknown) =>
  e && typeof e === "object" && "name" in e ? String(e.name) : "";

export function useVoiceCaret({
  onCommitTranscript, lang = typeof navigator !== "undefined" && navigator.language || "zh-CN",
  silenceTimeoutMs = 2400, nothingHeardTimeoutMs = 3600, errorResetMs = 3200,
}: UseVoiceCaretOptions) {
  const [state, render] = useState<VoiceCaretState>("idle");
  const [interimTranscript, setText] = useState("");
  const [level, setLevel] = useState(0);
  const phase = useRef<VoiceCaretState>("idle");
  const epoch = useRef(0);
  const current = useRef<Recognition | null>(null);
  const engine = useRef<SpeechRecognitionCtor | null>(null);
  const heard = useRef("");
  const uncertain = useRef(false);
  const alarm = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  function move(next: VoiceCaretState) {
    phase.current = next;
    render(next);
  }

  const release = useCallback(() => {
    epoch.current++;
    clearTimeout(alarm.current);
    const rec = current.current;
    current.current = null;
    engine.current = null;
    if (rec) {
      rec.onresult = rec.onerror = rec.onend = rec.onaudiostart = rec.onspeechstart = null;
      try { rec.abort(); } catch { /* Already ended. */ }
    }
    heard.current = "";
    uncertain.current = false;
  }, []);

  const cancel = useCallback(() => {
    release();
    phase.current = "idle";
    render("idle");
    setText("");
    setLevel(0);
  }, [release]);

  useEffect(() => {
    cancel();
    const hide = () => { if (document.hidden) cancel(); };
    window.addEventListener("pagehide", cancel);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("pagehide", cancel);
      document.removeEventListener("visibilitychange", hide);
      release();
    };
  }, [cancel, release, lang]);

  function fail(reason: VoiceCaretState) {
    cancel();
    move(reason);
    if (reason === "unsupported" || reason === "nothing-heard") {
      alarm.current = setTimeout(cancel, errorResetMs);
    }
  }

  // Each CTA is a separate user gesture. In particular, no .then() starts a mic.
  async function check(install = false) {
    if (install ? phase.current !== "downloadable" : !["idle", "downloading", "setup-error"].includes(phase.current)) return;
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor || (engine.current && engine.current !== Ctor)) return fail("unsupported");
    engine.current = Ctor;
    const id = ++epoch.current;
    const options: Options = { langs: [lang], processLocally: true, quality: "dictation" };
    move(install ? "installing" : "checking");
    try {
      if (install) {
        const installed = await Ctor.install(options);
        if (epoch.current !== id) return;
        if (installed !== true) return fail("setup-error");
      }
      const status = await Ctor.available(options);
      if (epoch.current !== id) return;
      if (status === "available") move("ready");
      else if (status === "downloading" || status === "downloadable") move(status);
      else fail("unavailable");
    } catch (e) {
      if (epoch.current === id) fail(["NotAllowedError", "SecurityError"].includes(exceptionName(e)) ? "service-blocked" : "setup-error");
    }
  }

  function finish() {
    if (!heard.current) return fail("nothing-heard");
    const text = heard.current;
    const partial = uncertain.current;
    release();
    heard.current = text;
    setLevel(0);
    move(partial ? "partial" : "preview");
  }

  function stop() {
    if (phase.current === "waking") return cancel();
    if (phase.current !== "listening") return;
    move("thinking");
    clearTimeout(alarm.current);
    alarm.current = setTimeout(finish, 1800);
    try { current.current?.stop(); } catch { finish(); }
  }

  function start() {
    if (phase.current === "idle") return void check();
    if (phase.current !== "ready") return;
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor || Ctor !== engine.current) return fail("unsupported");
    const id = ++epoch.current;
    move("waking");
    try {
      const rec = new Ctor();
      current.current = rec;
      if (typeof rec.processLocally !== "boolean") return fail("unsupported");
      rec.processLocally = true;
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = lang;
      if (rec.processLocally !== true) return fail("unsupported");

      function listen() {
        if (id !== epoch.current || phase.current !== "waking") return;
        clearTimeout(alarm.current);
        move("listening");
        alarm.current = setTimeout(() => fail("nothing-heard"), nothingHeardTimeoutMs);
      }
      rec.onaudiostart = listen;
      rec.onspeechstart = () => {
        if (id !== epoch.current) return;
        listen();
        setLevel(0.6);
      };
      rec.onresult = ({ results }) => {
        if (id !== epoch.current) return;
        listen();
        // Web Speech sends a cumulative list, including replacements of interim results.
        let text = "";
        let partial = false;
        for (const result of Array.from(results)) {
          const phrase = result[0]?.transcript?.trim();
          if (!phrase) continue;
          text = appendVoiceSegment(text, phrase);
          if (!result.isFinal) partial = true;
        }
        heard.current = text;
        uncertain.current = partial;
        setText(text);
        setLevel(text ? 0.8 : 0);
        if (phase.current === "listening") {
          clearTimeout(alarm.current);
          alarm.current = setTimeout(stop, silenceTimeoutMs);
        }
      };
      rec.onerror = ({ error }) => { if (id === epoch.current) fail(messageFor(error)); };
      rec.onend = () => { if (id === epoch.current) finish(); };
      // Waiting for permission is not silence. Do not open a second stream for the visual meter.
      alarm.current = setTimeout(() => fail("recognition-error"), 30000);
      rec.start();
    } catch (e) {
      if (id === epoch.current) fail(messageFor(exceptionName(e)));
    }
  }

  function insert() {
    if ((phase.current !== "partial" && phase.current !== "preview") || !heard.current) return;
    const text = heard.current;
    cancel();
    onCommitTranscript(text);
  }

  return { state, lang, isActive: isVoiceCaretActiveState(state), supported: Boolean(getSpeechRecognitionCtor()),
    level, interimTranscript, sparkActive: state === "preview", start, stop, cancel, dismiss: cancel, insert,
    install: () => void check(true), check: () => void check() };
}
export type UseVoiceCaretResult = ReturnType<typeof useVoiceCaret>;
