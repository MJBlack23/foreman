import { describe, expect, it } from "vitest";
import { AppTagsStore } from "./appTags.ts";
import { openDb } from "./db.ts";

describe("AppTagsStore", () => {
  it("starts with the eight tags from the database, in order", () => {
    const store = new AppTagsStore(openDb(":memory:"));
    expect(store.names()).toEqual(["go", "javascript", "typescript", "hono", "express", "modern", "legacy", "event system"]);
  });

  it("adds tags to the end of the list, tidied, and refuses odd names", () => {
    const store = new AppTagsStore(openDb(":memory:"));
    expect(store.addName("  Node  18 ")).toBe(true);
    expect(store.addName("go")).toBe(true);
    expect(store.addName("")).toBe(false);
    expect(store.addName("drop table;")).toBe(false);
    expect(store.names().slice(-2)).toEqual(["event system", "node 18"]);
    expect(store.set("mailer", ["node 18", "go"])).toBe(true);
    expect(store.all().mailer).toEqual(["go", "node 18"]);
  });

  it("replaces an app's tags and lists them in tag order", () => {
    const store = new AppTagsStore(openDb(":memory:"));
    expect(store.set("mailer", ["legacy", "go"])).toBe(true);
    expect(store.set("api-server", ["typescript", "hono", "event system"])).toBe(true);
    expect(store.all()).toEqual({ "api-server": ["typescript", "hono", "event system"], mailer: ["go", "legacy"] });
    store.set("mailer", ["modern"]);
    expect(store.all().mailer).toEqual(["modern"]);
    store.set("mailer", []);
    expect(store.all()).not.toHaveProperty("mailer");
  });

  it("rejects unknown tags and bad app names without changing anything", () => {
    const store = new AppTagsStore(openDb(":memory:"));
    store.set("mailer", ["go"]);
    expect(store.set("mailer", ["go", "rust"])).toBe(false);
    expect(store.set("Not An App", ["go"])).toBe(false);
    expect(store.set("mailer", [42])).toBe(false);
    expect(store.all()).toEqual({ mailer: ["go"] });
  });
});
