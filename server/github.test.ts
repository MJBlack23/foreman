import { describe, expect, it, vi } from "vitest";
import { GitHub } from "./github.ts";

describe("GitHub kill switch and cooldown", () => {
  it("makes no request while switched off", async () => {
    const gh = new GitHub("fake-token");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    gh.enabled = false;
    await expect(gh.get("GET /user")).rejects.toThrow(/switched off/);
    await expect(gh.branchesMatching(["plat-1"])).rejects.toThrow(/switched off/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("starts in a saved cooldown, so a restart doesn't call GitHub early", async () => {
    const until = Date.now() + 60_000;
    const gh = new GitHub("fake-token", { load: () => ({ until, strikes: 1 }), save: () => {} });
    expect(gh.cooldownEndsAt).toBe(new Date(until).toISOString());
    await expect(gh.get("GET /user")).rejects.toThrow(/slow down/);
  });
});
