/** 768 dimensions, like the SQLite adapter's fixed vector table. */
export const TEST_DIMENSIONS = 768;
export const TEST_FINGERPRINT = "test-model/cls/f32";
export const OTHER_FINGERPRINT = "other-model/cls/f32";

/** An L2-normalized vector with the given non-zero components, e.g. `unitVector({ 0: 1 })`. */
export function unitVector(components: Readonly<Record<number, number>>): Float32Array {
  const vector = new Float32Array(TEST_DIMENSIONS);
  for (const [index, value] of Object.entries(components)) vector[Number(index)] = value;
  const norm = Math.hypot(...vector);
  if (norm === 0) throw new Error("unitVector: all components are zero");
  return vector.map((x) => x / norm);
}
