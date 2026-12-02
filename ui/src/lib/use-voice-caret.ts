import { useCallback, useEffect, useRef, useState } from "react";

export type VoiceCaretState =
  | "idle"
  | "waking"
  | "listening"
  | "thinking"
  | "settling"
  | "mic-blocked"
  | "mic-lost"
  | "nothing-heard"
  | "unsupported";

export interface UseVoiceCaretOptions {
  onCommitTranscript: (segment: string) => void;
  lang?: string;
  silenceTimeoutMs?: number;
  nothingHeardTimeoutMs?: number;
  errorResetMs?: number;
}

export interface UseVoiceCaretResult {
  state: VoiceCaretState;
  isActive: boolean;
  supported: boolean;
  level: number;
  interimTranscript: string;
  sparkActive: boolean;
  start: () => void;
  stop: () => void;
  cancel: () => void;
  dismiss: () => void;
}

interface SpeechRecognitionAlternativeLike {
  transcript?: string;
}

interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  length?: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results?: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onaudiostart?: (() => void) | null;
  onspeechstart?: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;
type SessionPhase = "idle" | "active" | "stopping" | "errored";

const DEFAULT_SILENCE_MS = 2400;
const DEFAULT_NOTHING_HEARD_MS = 3600;
const DEFAULT_ERROR_RESET_MS = 3200;
const THINKING_DURATION_MS = 160;
const SETTLING_DURATION_MS = 240;
const SPARK_DURATION_MS = 520;

export function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as Record<string, unknown>;
  const ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
  return typeof ctor === "function" ? (ctor as SpeechRecognitionCtor) : null;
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

function mapSpeechError(errorCode?: string): "mic-blocked" | "mic-lost" | "nothing-heard" {
  switch (errorCode) {
    case "not-allowed":
    case "service-not-allowed":
      return "mic-blocked";
    case "no-speech":
      return "nothing-heard";
    case "audio-capture":
    case "aborted":
    case "network":
    default:
      return "mic-lost";
  }
}

export function isVoiceCaretActiveState(state: VoiceCaretState): boolean {
  return state === "waking" || state === "listening" || state === "thinking" || state === "settling";
}

/**
 * Living Voice Caret state machine powered by Web Speech API + optional Web Audio metering.
 * Degrades smoothly to speech-event pulses when getUserMedia/AudioContext is unavailable.
 */
export function useVoiceCaret({
  onCommitTranscript,
  lang,
  silenceTimeoutMs = DEFAULT_SILENCE_MS,
  nothingHeardTimeoutMs = DEFAULT_NOTHING_HEARD_MS,
  errorResetMs = DEFAULT_ERROR_RESET_MS,
}: UseVoiceCaretOptions): UseVoiceCaretResult {
  const [state, setState] = useState<VoiceCaretState>("idle");
  const [level, setLevel] = useState(0);
  const [interimTranscript, setInterimTranscript] = useState("");
  const [sparkActive, setSparkActive] = useState(false);

  const mountedRef = useRef(true);
  const phaseRef = useRef<SessionPhase>("idle");
  const sessionIdRef = useRef(0);
  const heardAnyTextRef = useRef(false);
  const interimRef = useRef("");
  const levelRef = useRef(0);
  const onCommitRef = useRef(onCommitTranscript);
  onCommitRef.current = onCommitTranscript;

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);

  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nothingHeardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const errorResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const thinkingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settlingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sparkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pulseDecayTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const clearTimer = (ref: React.MutableRefObject<ReturnType<typeof setTimeout> | null>) => {
    if (ref.current !== null) {
      clearTimeout(ref.current);
      ref.current = null;
    }
  };

  const clearAllTimers = useCallback(() => {
    clearTimer(silenceTimerRef);
    clearTimer(nothingHeardTimerRef);
    clearTimer(errorResetTimerRef);
    clearTimer(thinkingTimerRef);
    clearTimer(settlingTimerRef);
    clearTimer(sparkTimerRef);
    if (pulseDecayTimerRef.current !== null) {
      clearInterval(pulseDecayTimerRef.current);
      pulseDecayTimerRef.current = null;
    }
  }, []);

  const stopAudioMeter = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
    }
    rafRef.current = null;
    analyserRef.current = null;
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
      mediaStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      try {
        void Promise.resolve(ctx.close()).catch(() => {});
      } catch {}
    }
    if (pulseDecayTimerRef.current !== null) {
      clearInterval(pulseDecayTimerRef.current);
      pulseDecayTimerRef.current = null;
    }
    levelRef.current = 0;
    if (mountedRef.current) setLevel(0);
  }, []);

  const detachRecognition = useCallback((rec: SpeechRecognitionLike | null, mode: "stop" | "abort" | "none") => {
    if (!rec) return;
    rec.onstart = null;
    rec.onaudiostart = null;
    rec.onspeechstart = null;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    if (mode === "abort") {
      try {
        if (typeof rec.abort === "function") rec.abort();
        else rec.stop();
      } catch {}
    } else if (mode === "stop") {
      try {
        rec.stop();
      } catch {}
    }
  }, []);

  const cleanupAll = useCallback((recMode: "stop" | "abort" | "none" = "abort") => {
    clearAllTimers();
    stopAudioMeter();
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    detachRecognition(rec, recMode);
  }, [clearAllTimers, stopAudioMeter, detachRecognition]);

  const triggerSpark = useCallback(() => {
    if (!mountedRef.current) return;
    clearTimer(sparkTimerRef);
    setSparkActive(true);
    sparkTimerRef.current = setTimeout(() => {
      sparkTimerRef.current = null;
      if (mountedRef.current) setSparkActive(false);
    }, SPARK_DURATION_MS);
  }, []);

  const pulseFallbackLevel = useCallback((intensity = 0.65) => {
    if (!mountedRef.current || analyserRef.current) return;
    const clamped = Math.max(0.25, Math.min(1, intensity));
    levelRef.current = clamped;
    setLevel(clamped);
    if (pulseDecayTimerRef.current === null) {
      pulseDecayTimerRef.current = setInterval(() => {
        if (!mountedRef.current || analyserRef.current) {
          if (pulseDecayTimerRef.current !== null) {
            clearInterval(pulseDecayTimerRef.current);
            pulseDecayTimerRef.current = null;
          }
          return;
        }
        const next = levelRef.current * 0.7;
        if (next < 0.04) {
          levelRef.current = 0;
          setLevel(0);
          if (pulseDecayTimerRef.current !== null) {
            clearInterval(pulseDecayTimerRef.current);
            pulseDecayTimerRef.current = null;
          }
        } else {
          levelRef.current = Number(next.toFixed(3));
          setLevel(levelRef.current);
        }
      }, 90);
    }
  }, []);

  const enterErrorState = useCallback((errorState: Extract<VoiceCaretState, "mic-blocked" | "mic-lost" | "nothing-heard" | "unsupported">) => {
    sessionIdRef.current += 1;
    phaseRef.current = "errored";
    cleanupAll("abort");
    interimRef.current = "";
    if (!mountedRef.current) return;
    setInterimTranscript("");
    setSparkActive(false);
    setState(errorState);
    errorResetTimerRef.current = setTimeout(() => {
      errorResetTimerRef.current = null;
      if (mountedRef.current && phaseRef.current === "errored") {
        phaseRef.current = "idle";
        setState("idle");
      }
    }, errorResetMs);
  }, [cleanupAll, errorResetMs]);

  const commitSegment = useCallback((segment: string) => {
    const normalized = segment.replace(/\s+/g, " ").trim();
    if (!normalized) return;
    onCommitRef.current(normalized);
    triggerSpark();
  }, [triggerSpark]);

  const finishSettling = useCallback((sessionId: number) => {
    const flushRemaining = () => {
      const leftover = interimRef.current.trim();
      if (leftover) {
        interimRef.current = "";
        if (mountedRef.current) setInterimTranscript("");
        commitSegment(leftover);
      }
    };

    clearTimer(thinkingTimerRef);
    clearTimer(settlingTimerRef);
    thinkingTimerRef.current = setTimeout(() => {
      thinkingTimerRef.current = null;
      if (!mountedRef.current || sessionIdRef.current !== sessionId || phaseRef.current !== "stopping") return;
      flushRemaining();
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      detachRecognition(rec, "none");
      setState("settling");
      settlingTimerRef.current = setTimeout(() => {
        settlingTimerRef.current = null;
        if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
        phaseRef.current = "idle";
        setState("idle");
      }, SETTLING_DURATION_MS);
    }, THINKING_DURATION_MS);
  }, [commitSegment, detachRecognition]);

  const stop = useCallback(() => {
    if (phaseRef.current !== "active") return;
    const sessionId = sessionIdRef.current;
    phaseRef.current = "stopping";
    clearTimer(silenceTimerRef);
    clearTimer(nothingHeardTimerRef);
    stopAudioMeter();
    if (mountedRef.current) setState("thinking");
    try {
      recognitionRef.current?.stop();
    } catch {}
    finishSettling(sessionId);
  }, [finishSettling, stopAudioMeter]);

  const cancel = useCallback(() => {
    sessionIdRef.current += 1;
    phaseRef.current = "idle";
    cleanupAll("abort");
    interimRef.current = "";
    if (!mountedRef.current) return;
    setInterimTranscript("");
    setSparkActive(false);
    setState("idle");
  }, [cleanupAll]);

  const dismiss = useCallback(() => {
    if (phaseRef.current !== "errored") return;
    clearTimer(errorResetTimerRef);
    phaseRef.current = "idle";
    if (mountedRef.current) setState("idle");
  }, []);

  const startAudioMeter = useCallback((sessionId: number) => {
    if (typeof navigator === "undefined" || typeof navigator.mediaDevices?.getUserMedia !== "function") return;
    let pendingStream: Promise<MediaStream>;
    try {
      pendingStream = Promise.resolve(navigator.mediaDevices.getUserMedia({ audio: true }));
    } catch {
      return;
    }
    void pendingStream.then((stream) => {
      if (!stream || typeof stream.getTracks !== "function") return;
      if (!mountedRef.current || sessionIdRef.current !== sessionId || phaseRef.current !== "active") {
        for (const track of stream.getTracks()) {
          try { track.stop(); } catch {}
        }
        return;
      }
      mediaStreamRef.current = stream;
      const AudioCtx = typeof window !== "undefined"
        ? (window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined;
      if (!AudioCtx) return;
      try {
        const ctx = new AudioCtx();
        audioCtxRef.current = ctx;
        if (ctx.state === "suspended") void ctx.resume().catch(() => {});
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        analyserRef.current = analyser;
        const data = new Uint8Array(analyser.frequencyBinCount || 128);
        const tick = () => {
          if (!mountedRef.current || sessionIdRef.current !== sessionId || phaseRef.current !== "active" || !analyserRef.current) {
            return;
          }
          analyserRef.current.getByteTimeDomainData(data);
          let sumSq = 0;
          for (let i = 0; i < data.length; i += 1) {
            const norm = (data[i] - 128) / 128;
            sumSq += norm * norm;
          }
          const rms = Math.sqrt(sumSq / (data.length || 1));
          const normalized = Math.min(1, Math.max(0, rms * 3.4));
          const smoothed = Number((levelRef.current * 0.55 + normalized * 0.45).toFixed(3));
          levelRef.current = smoothed;
          setLevel(smoothed);
          if (typeof requestAnimationFrame === "function") {
            rafRef.current = requestAnimationFrame(tick);
          }
        };
        if (typeof requestAnimationFrame === "function") {
          rafRef.current = requestAnimationFrame(tick);
        }
      } catch {
        // Fallback to speech event pulses if AudioContext setup fails.
      }
    }).catch(() => {
      // Permission or missing mic device in getUserMedia degrades smoothly to speech pulses.
    });
  }, []);

  const start = useCallback(() => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      enterErrorState("unsupported");
      return;
    }

    cleanupAll("abort");
    const sessionId = ++sessionIdRef.current;
    phaseRef.current = "active";
    heardAnyTextRef.current = false;
    interimRef.current = "";
    setInterimTranscript("");
    setSparkActive(false);
    setState("waking");

    const scheduleSilenceConvergence = () => {
      clearTimer(silenceTimerRef);
      silenceTimerRef.current = setTimeout(() => {
        silenceTimerRef.current = null;
        if (mountedRef.current && sessionIdRef.current === sessionId && phaseRef.current === "active") {
          stop();
        }
      }, silenceTimeoutMs);
    };

    nothingHeardTimerRef.current = setTimeout(() => {
      nothingHeardTimerRef.current = null;
      if (mountedRef.current && sessionIdRef.current === sessionId && phaseRef.current === "active" && !heardAnyTextRef.current) {
        enterErrorState("nothing-heard");
      }
    }, nothingHeardTimeoutMs);

    startAudioMeter(sessionId);

    let recognition: SpeechRecognitionLike;
    try {
      recognition = new Ctor();
    } catch {
      enterErrorState("mic-lost");
      return;
    }

    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = lang ?? (typeof navigator !== "undefined" && navigator.language ? navigator.language : "zh-CN");
    recognitionRef.current = recognition;

    const ensureListening = () => {
      if (!mountedRef.current || sessionIdRef.current !== sessionId || phaseRef.current !== "active") return false;
      setState((prev) => (prev === "waking" ? "listening" : prev));
      return true;
    };

    recognition.onstart = () => {
      ensureListening();
    };
    recognition.onaudiostart = () => {
      ensureListening();
    };
    recognition.onspeechstart = () => {
      if (ensureListening()) pulseFallbackLevel(0.6);
    };

    recognition.onresult = (event) => {
      if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
      if (phaseRef.current !== "active" && phaseRef.current !== "stopping") return;
      if (phaseRef.current === "active") ensureListening();

      const results = event?.results;
      if (!results) return;
      const startIndex = typeof event.resultIndex === "number" && event.resultIndex >= 0 ? event.resultIndex : 0;
      let committedBatch = "";
      let interimBatch = "";

      for (let i = startIndex; i < results.length; i += 1) {
        const res = results[i];
        const transcript = res?.[0]?.transcript ?? "";
        if (!transcript) continue;
        if (res?.isFinal) {
          committedBatch = appendVoiceSegment(committedBatch, transcript);
        } else {
          interimBatch = appendVoiceSegment(interimBatch, transcript);
        }
      }

      if (committedBatch || interimBatch) {
        heardAnyTextRef.current = true;
        clearTimer(nothingHeardTimerRef);
        pulseFallbackLevel(0.75);
      }

      if (committedBatch) {
        interimRef.current = interimBatch;
        setInterimTranscript(interimBatch);
        commitSegment(committedBatch);
      } else if (interimBatch !== interimRef.current) {
        interimRef.current = interimBatch;
        setInterimTranscript(interimBatch);
      }

      if (phaseRef.current === "active" && heardAnyTextRef.current) {
        scheduleSilenceConvergence();
      }
    };

    recognition.onerror = (event) => {
      if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
      if (phaseRef.current !== "active" && phaseRef.current !== "stopping") return;
      enterErrorState(mapSpeechError(event?.error));
    };

    recognition.onend = () => {
      if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
      if (phaseRef.current === "active") {
        if (heardAnyTextRef.current) stop();
        else enterErrorState("nothing-heard");
      }
    };

    try {
      recognition.start();
    } catch (err) {
      const code = err instanceof Error ? err.name : "";
      enterErrorState(code === "NotAllowedError" ? "mic-blocked" : "mic-lost");
    }
  }, [cleanupAll, commitSegment, enterErrorState, lang, nothingHeardTimeoutMs, pulseFallbackLevel, silenceTimeoutMs, startAudioMeter, stop]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionIdRef.current += 1;
      phaseRef.current = "idle";
      cleanupAll("abort");
    };
  }, [cleanupAll]);

  const supported = Boolean(getSpeechRecognitionCtor());
  return {
    state,
    isActive: isVoiceCaretActiveState(state),
    supported,
    level,
    interimTranscript,
    sparkActive,
    start,
    stop,
    cancel,
    dismiss,
  };
}
