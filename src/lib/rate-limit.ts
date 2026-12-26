import { isIP } from "node:net";

type HeaderGetter = { get(name: string): string | null };

/**
 * The visitor's address, from the one header Cloudflare sets itself. A client
 * can put anything in `x-forwarded-for` (Cloudflare only appends to it), so
 * trusting it would let every guess start a fresh limit. Missing or invalid
 * addresses share a bucket instead of bypassing limits.
 */
export function clientIp(headers: HeaderGetter): string {
  const address = headers.get("cf-connecting-ip")?.trim();
  return address && isIP(address) ? address : "unknown";
}
