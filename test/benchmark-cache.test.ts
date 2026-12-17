import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SCENARIOS } from "../src/benchmark-scenarios.js";
import {
  BENCHMARK_PUBLIC_ORIGINS,
  benchmarkCacheControl,
  benchmarkReadPaths,
  invalidateBenchmarkReadCaches,
  serveCachedBenchmarkJson,
} from "../src/benchmark-cache.js";

type CacheGlobals = typeof globalThis & { caches?: { default: MockCache } };

class MockCache {
  store = new Map<string, Response>();
  async match(request: Request): Promise<Response | undefined> {
    const found = this.store.get(request.url);
    return found ? found.clone() : undefined;
  }
  async put(request: Request, response: Response): Promise<void> {
    this.store.set(request.url, response.clone());
  }
  async delete(request: Request): Promise<boolean> {
    return this.store.delete(request.url);
  }
}

let restoreCaches: (() => void) | null = null;

function installCache(): MockCache {
  const cache = new MockCache();
  const previous = (globalThis as CacheGlobals).caches;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { default: cache },
  });
  restoreCaches = () => {
    if (previous === undefined) {
      delete (globalThis as CacheGlobals).caches;
    } else {
      Object.defineProperty(globalThis, "caches", { configurable: true, value: previous });
    }
    restoreCaches = null;
  };
  return cache;
}

afterEach(() => {
  restoreCaches?.();
});

describe("benchmark response cache", () => {
  it("serves a second GET from the Workers cache and keeps the JSON shape", async () => {
    const cache = installCache();
    const url = "https://www.disvr.top/api/benchmark";
    let loads = 0;
    const pending: Promise<unknown>[] = [];

    const first = await serveCachedBenchmarkJson(
      url,
      async () => {
        loads += 1;
        return { success: true, data: [{ scenario_id: "web-search", top_tool: "AlphaTool" }] };
      },
      (promise) => { pending.push(promise); },
    );
    await Promise.all(pending);

    expect(loads).toBe(1);
    expect(first.headers.get("X-Benchmark-Cache")).toBe("MISS");
    expect(first.headers.get("Cache-Control")).toBe(benchmarkCacheControl());
    expect(await first.json()).toEqual({
      success: true,
      data: [{ scenario_id: "web-search", top_tool: "AlphaTool" }],
    });
    expect(cache.store.has(url)).toBe(true);

    const second = await serveCachedBenchmarkJson(url, async () => {
      loads += 1;
      return { success: true, data: [] };
    });
    expect(loads).toBe(1);
    expect(second.headers.get("X-Benchmark-Cache")).toBe("HIT");
    expect(await second.json()).toEqual({
      success: true,
      data: [{ scenario_id: "web-search", top_tool: "AlphaTool" }],
    });
  });

  it("keeps distinct cache entries for leaderboard limit query strings", async () => {
    installCache();
    const base = "https://api.disvr.top/api/benchmark/web-search";
    await serveCachedBenchmarkJson(`${base}?limit=10`, async () => ({ success: true, data: ["ten"] }));
    await serveCachedBenchmarkJson(`${base}?limit=20`, async () => ({ success: true, data: ["twenty"] }));

    const ten = await serveCachedBenchmarkJson(`${base}?limit=10`, async () => ({ success: true, data: ["fresh"] }));
    expect(ten.headers.get("X-Benchmark-Cache")).toBe("HIT");
    expect(await ten.json()).toEqual({ success: true, data: ["ten"] });
  });

  it("does not cache a failed load", async () => {
    const cache = installCache();
    const url = "https://www.disvr.top/api/benchmark/web-search";
    await expect(serveCachedBenchmarkJson(url, async () => {
      throw new Error("d1 read failed");
    })).rejects.toThrow("d1 read failed");
    expect(cache.store.size).toBe(0);
  });

  it("still returns Cache-Control when the Cache API is missing", async () => {
    delete (globalThis as CacheGlobals).caches;
    const response = await serveCachedBenchmarkJson(
      "https://www.disvr.top/api/benchmark/scenarios",
      async () => ({ success: true, data: [] }),
    );
    expect(response.headers.get("Cache-Control")).toBe(benchmarkCacheControl());
    expect(await response.json()).toEqual({ success: true, data: [] });
  });

  it("purges overview, scenario list, and each scenario leaderboard", async () => {
    const cache = installCache();
    const paths = benchmarkReadPaths();
    expect(paths).toContain("/api/benchmark");
    expect(paths).toContain("/api/benchmark/scenarios");
    for (const scenario of DEFAULT_SCENARIOS) {
      expect(paths).toContain(`/api/benchmark/${scenario.id}`);
    }

    for (const origin of BENCHMARK_PUBLIC_ORIGINS) {
      for (const path of paths) {
        const url = new URL(path, origin).toString();
        await serveCachedBenchmarkJson(url, async () => ({ success: true, data: path }));
      }
    }
    const preview = "https://preview.example/api/benchmark";
    await serveCachedBenchmarkJson(preview, async () => ({ success: true, data: "preview" }));
    expect(cache.store.size).toBe(BENCHMARK_PUBLIC_ORIGINS.length * paths.length + 1);

    await invalidateBenchmarkReadCaches("https://preview.example");
    expect(cache.store.size).toBe(0);
  });
});
