export interface PollCheckoutOptions<T> {
  fetchStatus: () => Promise<T>;
  isTerminal?: (result: T) => boolean;
  intervalMs?: number;
  maxAttempts?: number;
  onUpdate?: (result: T) => void;
}

export function redirectToCheckout(checkoutUrl: string): void {
  const parsed = new URL(checkoutUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Invalid Pedxo checkout URL protocol.");
  }
  if (typeof window !== "undefined" && window.location) {
    window.location.assign(parsed.href);
  }
}

export async function pollCheckoutStatus<T>(options: PollCheckoutOptions<T>): Promise<T> {
  const {
    fetchStatus,
    isTerminal = (res: any) =>
      ["confirmed", "paid", "cancelled", "expired", "payment_failed", "refunded"].includes(
        String(res?.status || res?.checkout_status || "").toLowerCase(),
      ),
    intervalMs = 2000,
    maxAttempts = 15,
    onUpdate,
  } = options;

  let latest!: T;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    latest = await fetchStatus();
    onUpdate?.(latest);
    if (isTerminal(latest)) {
      return latest;
    }
    if (attempt < maxAttempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  return latest;
}
