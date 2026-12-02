import type { TestContext } from "node:test";
import { E2E_CONFIG, type E2EPhase } from "./config.ts";

export type FeatureId = `F${number}`;
export type TestTier = 1 | 2 | 3 | 4;

export function testId(feature: FeatureId | number, tier: TestTier, index: number, title: string): string {
  const featureNum = typeof feature === "number" ? feature : Number(feature.slice(1));
  if (!Number.isInteger(featureNum) || featureNum <= 0) {
    throw new Error(`Invalid feature identifier: ${String(feature)}`);
  }
  const padded = String(index).padStart(2, "0");
  return `[F${featureNum}-T${tier}-${padded}] ${title}`;
}

export function currentPhase(): E2EPhase {
  return E2E_CONFIG.phase;
}

export function phaseGate(requiredPhase: E2EPhase, t: TestContext, reason: string): boolean {
  if (requiredPhase === "B" && currentPhase() === "A") {
    t.skip(`[Phase B pending] ${reason}`);
    return false;
  }
  return true;
}

export function requirePhaseB(t: TestContext, reason: string): boolean {
  return phaseGate("B", t, reason);
}
