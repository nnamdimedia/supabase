import Stripe from "https://esm.sh/stripe@17.3.0?target=deno";

export function isNfinityBrand(brand?: string | null): boolean {
  return String(brand ?? "").toLowerCase().includes("nfinity");
}

export function getStripeForBrand(brand?: string | null): Stripe {
  const nsKey = Deno.env.get("STRIPE_SECRET_KEY_NS");
  const nmcKey = Deno.env.get("STRIPE_SECRET_KEY_NMC");
  const fallback = Deno.env.get("STRIPE_SECRET_KEY");
  const secretKey = isNfinityBrand(brand)
    ? (nsKey || fallback)
    : (nmcKey || fallback);
  if (!secretKey) throw new Error(`Missing Stripe secret key for brand: ${brand || "nmc"}`);
  return new Stripe(secretKey, { apiVersion: "2024-06-20" });
}

export function getWebhookSecretForBrand(brand?: string | null): string {
  const nsSec = Deno.env.get("STRIPE_WEBHOOK_SECRET_NS");
  const nmcSec = Deno.env.get("STRIPE_WEBHOOK_SECRET_NMC");
  const fallback = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
  return isNfinityBrand(brand) ? (nsSec || fallback) : (nmcSec || fallback);
}