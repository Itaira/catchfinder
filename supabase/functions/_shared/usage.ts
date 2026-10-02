import { HttpError } from "./errors.ts";
import type { Profile } from "./profile.ts";

// Minimal data access the handlers need; db.ts implements it with the
// service-role client, tests pass in-memory fakes.
export interface DbClient {
  getProfile(userId: string): Promise<Profile | null>;
  updateProfile(userId: string, patch: Partial<Profile>): Promise<void>;
  incrementUsage(a: { userId: string; day: string; listings: number; requests: number; tokensIn: number; tokensOut: number }): Promise<void>;
  todayUsage(userId: string, day: string): Promise<{ listings: number; requests: number }>;
}
export const PRO_DAILY_LISTINGS = Number(Deno.env.get("PRO_DAILY_LISTINGS")) || 5000;

export function utcDay(d = new Date()): string { return d.toISOString().slice(0, 10); }

// The worker sends rank batches as "Listings (index|price|title):\n0|₪10|Chair\n…".
// Count lines shaped like `<int>|…`; anything else counts 0 (never throws).
export function countRankListings(parts: Array<{ type?: string; text?: string; url?: string }> | undefined): number {
  const first = (parts || []).find((p) => p && p.type === "text" && typeof p.text === "string");
  if (!first) return 0;
  return first.text!.split("\n").filter((l) => /^\d+\|/.test(l.trim())).length;
}

export async function enforceDailyCap(db: DbClient, userId: string, listings: number, cap = PRO_DAILY_LISTINGS): Promise<void> {
  if (listings <= 0) return;
  const today = await db.todayUsage(userId, utcDay());
  if (today.listings + listings > cap) throw new HttpError(429, "Pro daily fair-use limit reached — try again tomorrow.");
}

export async function meter(db: DbClient, userId: string, a: { listings?: number; requests?: number; tokensIn?: number; tokensOut?: number }): Promise<void> {
  try {
    await db.incrementUsage({ userId, day: utcDay(), listings: a.listings || 0, requests: a.requests ?? 1, tokensIn: a.tokensIn || 0, tokensOut: a.tokensOut || 0 });
  } catch (e) { console.error("[cf] meter failed", e); } // never fail a request over bookkeeping
}
