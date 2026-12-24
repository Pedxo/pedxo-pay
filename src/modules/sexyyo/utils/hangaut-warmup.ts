const DEFAULT_HANGAUT_API_URL = "https://hangaut-locationapi.onrender.com";
const WARMUP_THROTTLE_MS = 3 * 60 * 1000;
let lastWarmupAt = 0;

/**
 * Fires non-blocking warmup requests to Hangaut's public property and party
 * endpoints so its Render instance starts waking before the user navigates there.
 */
export function warmHangautServer(force = false): void {
  if (process.env.NODE_ENV === "test" || process.env.JEST_WORKER_ID) {
    return;
  }

  const now = Date.now();
  if (!force && now - lastWarmupAt < WARMUP_THROTTLE_MS) {
    return;
  }
  lastWarmupAt = now;

  const baseUrl = (
    process.env.HANGAUT_API_URL?.trim() || DEFAULT_HANGAUT_API_URL
  ).replace(/\/+$/, "");
  if (!baseUrl) return;

  const endpoints = [
    `${baseUrl}/property/grouped-by-location`,
    `${baseUrl}/parties/grouped-by-location`,
  ];

  for (const url of endpoints) {
    void fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(65_000),
    }).catch(() => {
      // Best-effort warmup; never block PedxoPay requests
    });
  }
}
