import { DEFAULT_SCENARIOS } from "./benchmark-scenarios.js";

// Benchmark writes only happen on POST /admin/benchmark (the daily cron is
// disabled in production). Workers Cache is colo-local, so a purge only
// clears the colo that handled the write. s-maxage is what the Cache API
// honors for its own TTL; max-age is what browsers keep.
export const BENCHMARK_BROWSER_CACHE_SECONDS = 5 * 60;
export const BENCHMARK_EDGE_CACHE_SECONDS = 60 * 60;

export function benchmarkCacheControl(): string {
  return `public, max-age=${BENCHMARK_BROWSER_CACHE_SECONDS}, s-maxage=${BENCHMARK_EDGE_CACHE_SECONDS}`;
}

// Hosts that actually serve GET /api/benchmark. Purging these plus the origin
// of the request that wrote new results covers the public entry points.
export const BENCHMARK_PUBLIC_ORIGINS = [
  "https://www.disvr.top",
  "https://api.disvr.top",
  "https://disvr.yanchen330.workers.dev",
] as const;

export function benchmarkReadPaths(): string[] {
  const paths = ["/api/benchmark", "/api/benchmark/scenarios"];
  for (const scenario of DEFAULT_SCENARIOS) {
    paths.push(`/api/benchmark/${scenario.id}`);
    // The route defaults to limit=20. That query string is a different cache key
    // from the bare path the benchmark page fetches.
    paths.push(`/api/benchmark/${scenario.id}?limit=20`);
  }
  return paths;
}

function cacheStorage(): Cache | null {
  try {
    const cachesGlobal = (globalThis as { caches?: CacheStorage }).caches;
    return cachesGlobal?.default ?? null;
  } catch {
    return null;
  }
}

function cacheKeyFor(url: string): Request {
  return new Request(url, { method: "GET" });
}

/**
 * Cache a public benchmark JSON response in the Workers Cache API.
 * The cache key is the full request URL, so /api/benchmark/:id?limit=10 and
 * limit=20 do not share an entry. Loader errors are not cached.
 */
export async function serveCachedBenchmarkJson(
  requestUrl: string,
  load: () => Promise<unknown>,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const cache = cacheStorage();
  const cacheKey = cacheKeyFor(requestUrl);

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const headers = new Headers(hit.headers);
        headers.set("X-Benchmark-Cache", "HIT");
        return new Response(hit.body, { status: hit.status, headers });
      }
    } catch (err) {
      console.error("benchmark cache read failed:", err);
    }
  }

  const payload = await load();
  const response = Response.json(payload, {
    headers: {
      "Cache-Control": benchmarkCacheControl(),
      "X-Benchmark-Cache": "MISS",
    },
  });

  if (cache) {
    const write = cache.put(cacheKey, response.clone()).catch((err) => {
      console.error("benchmark cache write failed:", err);
    });
    if (waitUntil) waitUntil(write);
    else await write;
  }

  return response;
}

/**
 * Drop cached benchmark GETs. Safe to call when the Cache API is unavailable.
 * Pass the origin of the write request so a non-production host is purged too.
 */
export async function invalidateBenchmarkReadCaches(extraOrigin?: string): Promise<void> {
  const cache = cacheStorage();
  if (!cache) return;

  const origins = new Set<string>(BENCHMARK_PUBLIC_ORIGINS);
  if (extraOrigin) origins.add(extraOrigin);

  const deletions: Promise<unknown>[] = [];
  for (const origin of origins) {
    for (const path of benchmarkReadPaths()) {
      const request = cacheKeyFor(new URL(path, origin).toString());
      deletions.push(
        cache.delete(request).catch((err) => {
          console.error("benchmark cache delete failed:", err);
          return false;
        }),
      );
    }
  }
  await Promise.all(deletions);
}
