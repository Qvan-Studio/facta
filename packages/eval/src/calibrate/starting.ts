/*
 * The values the constants had before #19. Kept here, not read from the core, so a calibration run
 * gives the same result after the core's constants have changed.
 */
export const STARTING = {
  dedup: 0.95,
  related: 0.8,
  minVector: 0.55,
  promptMin: 0.7,
  promptMargin: 0.05,
  vectorWeight: 0.6,
  textWeight: 0.4,
  halfLifeDays: 30,
  minFactor: 0.5,
} as const;

/** q8 vectors differ slightly by CPU (#17): a similarity this close can fall on either side. */
export const NEAR_WINDOW = 0.002;
