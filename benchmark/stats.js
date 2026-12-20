export function measure(samples, completed, failures) {
  const sorted = samples.filter(Number.isFinite).sort((a, b) => a - b);
  const percentile = p => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] : null;
  return { completed, failures, durationMs: Number(sorted.reduce((a, b) => a + b, 0).toFixed(3)), medianMs: percentile(0.5), p95Ms: sorted.length >= 20 ? percentile(0.95) : null, samples: sorted.length };
}
