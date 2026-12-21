// scripts/keys.ts against a fake of Vercel's Global Config REST API.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "keys.ts");

type Item = { key: string; value: unknown; edgeConfigId: string; createdAt: number; updatedAt: number };
const items = new Map<string, Item>([["other", { key: "other", value: 1, edgeConfigId: "ecfg_test", createdAt: 1, updatedAt: 1 }]]);
const requests: { method: string; path: string; teamId: string | null; auth: string | null; body: unknown }[] = [];
let fake: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "PATCH" ? await req.json() : null;
      requests.push({ method: req.method, path: url.pathname, teamId: url.searchParams.get("teamId"), auth: req.headers.get("authorization"), body });
      if (req.headers.get("authorization") !== "Bearer vercel-token") {
        return Response.json({ error: { code: "forbidden", message: "Not authorized" } }, { status: 403 });
      }
      if (url.pathname !== "/v1/global-config/ecfg_test/items") return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
      if (req.method === "GET") return Response.json([...items.values()]);
      for (const change of (body as { items: { operation: string; key: string; value: unknown }[] }).items) {
        expect(change.operation).toBe("upsert");
        items.set(change.key, { key: change.key, value: change.value, edgeConfigId: "ecfg_test", createdAt: 2, updatedAt: 2 });
      }
      return Response.json({ status: "ok" });
    },
  });
});
afterAll(() => fake.stop(true));

async function run(...args: string[]) {
  const proc = Bun.spawn(["bun", SCRIPT, ...args], {
    env: {
      ...process.env,
      VERCEL_TOKEN: "vercel-token",
      EDGE_CONFIG_ID: "ecfg_test",
      VERCEL_TEAM_ID: "team_123",
      VERCEL_API_URL: `http://127.0.0.1:${fake.port}`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

const stored = () => items.get("keys")?.value as Record<string, { name: string; created_at: string; revoked?: boolean }>;

test("create, list, revoke and delete keys", async () => {
  const created = await run("create", "app-a");
  expect(created.code).toBe(0);
  const key = created.stdout.trim();
  expect(key).toMatch(/^orca_[A-Za-z0-9_-]{43}$/);
  const digest = createHash("sha256").update(key).digest("hex");
  expect(stored()[digest].name).toBe("app-a");
  expect(stored()[digest].revoked).toBeUndefined();
  expect(created.stderr).not.toContain(key);
  // The write is one upsert of the whole object, with the token and team on every request.
  const patch = requests.findLast((r) => r.method === "PATCH")!;
  expect(patch.body).toEqual({ items: [{ operation: "upsert", key: "keys", value: stored() }] });
  expect(requests.every((r) => r.auth === "Bearer vercel-token" && r.teamId === "team_123")).toBe(true);
  // Other items are left alone.
  expect(items.get("other")!.value).toBe(1);

  expect((await run("create", "app-b")).code).toBe(0);
  expect(Object.keys(stored())).toHaveLength(2);
  const duplicate = await run("create", "app-a");
  expect(duplicate.code).toBe(1);
  expect(duplicate.stderr).toContain("already exists");

  const listed = await run("list");
  expect(listed.code).toBe(0);
  expect(listed.stdout).toContain(`app-a\t`);
  expect(listed.stdout).toContain(`\tactive\t${digest.slice(0, 12)}`);
  expect(listed.stdout).not.toContain(key);
  expect(listed.stdout).not.toContain(digest);

  expect((await run("revoke", "app-a")).code).toBe(0);
  expect(stored()[digest].revoked).toBe(true);
  expect((await run("list")).stdout).toContain(`\trevoked\t${digest.slice(0, 12)}`);

  expect((await run("delete", "app-a")).code).toBe(0);
  expect(stored()[digest]).toBeUndefined();
  expect(Object.values(stored()).map((e) => e.name)).toEqual(["app-b"]);

  const missing = await run("revoke", "nope");
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain('No key named "nope"');
  expect((await run("create", "bad name")).code).toBe(1);
  expect((await run()).code).toBe(1);
});

test("API errors are reported without the token", async () => {
  const proc = Bun.spawn(["bun", SCRIPT, "list"], {
    env: { ...process.env, VERCEL_TOKEN: "wrong-token", EDGE_CONFIG_ID: "ecfg_test", VERCEL_API_URL: `http://127.0.0.1:${fake.port}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(proc.stderr).text();
  expect(await proc.exited).toBe(1);
  expect(stderr).toContain("HTTP 403: Not authorized");
  expect(stderr).not.toContain("wrong-token");
});
