import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Profile } from "./profile.ts";
import type { WebhookDb } from "./webhook.ts";

// Service-role client: bypasses RLS, used only inside functions.
// deno-lint-ignore no-explicit-any
export function supabaseDb(): WebhookDb & { raw: SupabaseClient<any, "public", "public"> } {
  const raw = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  return {
    raw,
    async getProfile(userId) {
      const { data, error } = await raw.from("profiles").select("*").eq("id", userId).maybeSingle();
      if (error) throw error;
      return (data as Profile | null) ?? null;
    },
    async updateProfile(userId, patch) {
      const { error } = await raw.from("profiles").update(patch).eq("id", userId);
      if (error) throw error;
    },
    async incrementUsage(a) {
      const { error } = await raw.rpc("increment_usage", { p_user_id: a.userId, p_day: a.day, p_listings: a.listings, p_requests: a.requests, p_tokens_in: a.tokensIn, p_tokens_out: a.tokensOut });
      if (error) throw error;
    },
    async todayUsage(userId, day) {
      const { data, error } = await raw.from("usage_daily").select("listings, requests").eq("user_id", userId).eq("day", day).maybeSingle();
      if (error) throw error;
      return { listings: (data as { listings?: number } | null)?.listings ?? 0, requests: (data as { requests?: number } | null)?.requests ?? 0 };
    },
    async recordEvent(id) {
      const { error } = await raw.from("webhook_events").insert({ id });
      if (!error) return true;
      if (error.code === "23505") return false; // unique violation = duplicate delivery
      throw error;
    },
    async forgetEvent(id) {
      const { error } = await raw.from("webhook_events").delete().eq("id", id);
      if (error) throw error;
    },
    async findProfileByCustomer(c) {
      const { data, error } = await raw.from("profiles").select("*").eq("paddle_customer_id", c).maybeSingle();
      if (error) throw error;
      return (data as Profile | null) ?? null;
    },
    async findProfileBySubscription(s) {
      const { data, error } = await raw.from("profiles").select("*").eq("paddle_subscription_id", s).maybeSingle();
      if (error) throw error;
      return (data as Profile | null) ?? null;
    }
  };
}
