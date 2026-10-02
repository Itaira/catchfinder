import { assertEquals, assertRejects } from "@std/assert";
import { countRankListings, enforceDailyCap, utcDay, type DbClient } from "./usage.ts";
import { HttpError } from "./errors.ts";

function fakeDb(listings: number): DbClient {
  return {
    getProfile: () => Promise.resolve(null),
    updateProfile: () => Promise.resolve(),
    incrementUsage: () => Promise.resolve(),
    todayUsage: () => Promise.resolve({ listings, requests: 0 })
  };
}
Deno.test("utcDay", () => { assertEquals(utcDay(new Date("2026-10-01T23:30:00Z")), "2026-10-01"); });
Deno.test("countRankListings counts index|price|title lines", () => {
  const parts = [{ type: "text", text: "Listings (index|price|title):\n0|₪10|Chair\n1|₪20|Table\n2|?|(no title)" }];
  assertEquals(countRankListings(parts), 3);
});
Deno.test("countRankListings tolerates missing/odd parts", () => {
  assertEquals(countRankListings([]), 0);
  assertEquals(countRankListings([{ type: "image", url: "x" }]), 0);
  assertEquals(countRankListings([{ type: "text", text: "no listings here" }]), 0);
  assertEquals(countRankListings(undefined as unknown as []), 0);
});
Deno.test("cap: under passes, over → 429", async () => {
  await enforceDailyCap(fakeDb(4900), "u", 100, 5000);
  const e = await assertRejects(() => enforceDailyCap(fakeDb(4901), "u", 100, 5000), HttpError);
  assertEquals(e.status, 429);
});
