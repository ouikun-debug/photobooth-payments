import type { BoothConfig } from './types';

/**
 * Build a booth `configOverride` delta vs global defaults.
 * Only top-level BoothConfig keys that differ from global are included so saving
 * a booth does not freeze the entire effectiveConfig as an override.
 */
export function computeBoothConfigOverride(
  globalConfig: BoothConfig,
  effectiveDraft: BoothConfig,
): Partial<BoothConfig> {
  const override: Partial<BoothConfig> = {};
  const keys = Object.keys(effectiveDraft) as Array<keyof BoothConfig>;
  for (const key of keys) {
    const globalVal = globalConfig[key];
    const draftVal = effectiveDraft[key];
    if (JSON.stringify(globalVal ?? null) !== JSON.stringify(draftVal ?? null)) {
      (override as Record<string, unknown>)[key] = structuredClone(draftVal);
    }
  }
  return override;
}
