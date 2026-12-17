import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  BENCHMARK_OVERVIEW_SQL,
  BENCHMARK_RANK_SQL,
  getBenchmarkOverview,
  getBenchmarkRankForService,
  getScenarioLeaderboard,
  LATEST_RUN_VERSION_SQL,
  SCENARIO_LEADERBOARD_SQL,
} from "../src/benchmark.js";

// The statement that read ~215,264,526 rows on D1. Kept here so the new
// query can be checked against the same rows, and so EXPLAIN still shows the
// nested correlated subquery that caused the repeated scans.
const LEGACY_BENCHMARK_OVERVIEW_SQL = `
SELECT bs.id as scenario_id, bs.name as scenario_name,
       (SELECT s.name FROM benchmark_results br2
        JOIN services s ON br2.service_id = s.id
        WHERE br2.scenario_id = bs.id AND br2.rank = 1
        ORDER BY br2.created_at DESC LIMIT 1) as top_tool,
       (SELECT br3.overall_score FROM benchmark_results br3
        WHERE br3.scenario_id = bs.id AND br3.rank = 1
        ORDER BY br3.created_at DESC LIMIT 1) as top_score,
       (SELECT COUNT(DISTINCT br4.service_id) FROM benchmark_results br4
        WHERE br4.scenario_id = bs.id
        AND br4.run_version = (SELECT run_version FROM benchmark_results WHERE scenario_id = bs.id ORDER BY created_at DESC LIMIT 1)
       ) as candidates_count,
       (SELECT MAX(br5.created_at) FROM benchmark_results br5
        WHERE br5.scenario_id = bs.id) as last_run
FROM benchmark_scenarios bs
ORDER BY bs.id`;

const MIGRATION_SQL = readFileSync(new URL("../migrations/0015_benchmark_indexes.sql", import.meta.url), "utf8");
const SCHEMA_SQL = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

type PlanRow = { id: number; parent: number; detail: string };

function explain(db: DatabaseSync, sql: string): PlanRow[] {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as unknown as PlanRow[];
}

function hasNestedCorrelatedSubquery(plan: PlanRow[]): boolean {
  const byId = new Map(plan.map((row) => [row.id, row]));
  const isCorrelated = (row: PlanRow) => row.detail.startsWith("CORRELATED SCALAR SUBQUERY");
  for (const row of plan) {
    if (!isCorrelated(row)) continue;
    let parentId = row.parent;
    while (parentId) {
      const parent = byId.get(parentId);
      if (!parent) break;
      if (isCorrelated(parent)) return true;
      parentId = parent.parent;
    }
  }
  return false;
}

function createBenchmarkDb(applyNewIndexes: boolean): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE benchmark_scenarios (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      category_match TEXT NOT NULL,
      tags_match TEXT,
      eval_weights TEXT NOT NULL DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE services (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE benchmark_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scenario_id TEXT NOT NULL,
      service_id TEXT NOT NULL,
      overall_score REAL NOT NULL,
      dimension_scores TEXT NOT NULL,
      rank INTEGER,
      run_version TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(scenario_id, service_id, run_version)
    );
    CREATE INDEX IF NOT EXISTS idx_benchmark_scenario ON benchmark_results(scenario_id, rank);
    CREATE INDEX IF NOT EXISTS idx_benchmark_service ON benchmark_results(service_id);
  `);
  if (applyNewIndexes) db.exec(MIGRATION_SQL);
  return db;
}

function insertResult(
  db: DatabaseSync,
  row: {
    scenarioId: string;
    serviceId: string;
    score: number;
    rank: number;
    runVersion: string;
    createdAt: string;
    dimensions?: string;
  },
) {
  db.prepare(
    `INSERT INTO benchmark_results
       (scenario_id, service_id, overall_score, dimension_scores, rank, run_version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.scenarioId,
    row.serviceId,
    row.score,
    row.dimensions ?? "{}",
    row.rank,
    row.runVersion,
    row.createdAt,
  );
}

function seedComparableData(db: DatabaseSync) {
  const scenario = db.prepare(
    `INSERT INTO benchmark_scenarios (id, name, description, category_match) VALUES (?, ?, ?, ?)`,
  );
  scenario.run("alpha-empty", "Alpha Empty", "no results", "none");
  scenario.run("file-management", "File Management", "files", "file");
  scenario.run("web-search", "Web Search", "search", "search");

  const service = db.prepare(`INSERT INTO services (id, name) VALUES (?, ?)`);
  service.run("s1", "AlphaTool");
  service.run("s2", "BetaTool");
  service.run("s3", "GammaTool");
  service.run("ghost", "GhostTool");

  insertResult(db, { scenarioId: "file-management", serviceId: "s1", score: 70, rank: 1, runVersion: "2026-01-01", createdAt: "2026-01-01 00:00:01" });
  insertResult(db, { scenarioId: "file-management", serviceId: "s2", score: 60, rank: 2, runVersion: "2026-01-01", createdAt: "2026-01-01 00:00:02" });
  insertResult(db, { scenarioId: "file-management", serviceId: "s2", score: 88, rank: 1, runVersion: "2026-06-01", createdAt: "2026-06-01 00:00:01" });
  insertResult(db, { scenarioId: "file-management", serviceId: "s3", score: 50, rank: 2, runVersion: "2026-06-01", createdAt: "2026-06-01 00:00:02" });
  insertResult(db, { scenarioId: "file-management", serviceId: "s1", score: 40, rank: 3, runVersion: "2026-06-01", createdAt: "2026-06-01 00:00:03" });

  insertResult(db, { scenarioId: "web-search", serviceId: "s1", score: 10, rank: 1, runVersion: "2026-02-01", createdAt: "2026-02-01 00:00:01" });
  insertResult(db, { scenarioId: "web-search", serviceId: "s2", score: 9, rank: 2, runVersion: "2026-02-01", createdAt: "2026-02-01 00:00:02" });
  insertResult(db, { scenarioId: "web-search", serviceId: "ghost", score: 99, rank: 1, runVersion: "2026-07-01", createdAt: "2026-07-01 00:00:01" });
  insertResult(db, { scenarioId: "web-search", serviceId: "s3", score: 70, rank: 2, runVersion: "2026-07-01", createdAt: "2026-07-01 00:00:05" });
  db.prepare(`DELETE FROM services WHERE id = 'ghost'`).run();
}

type OverviewRow = {
  scenario_id: string;
  scenario_name: string;
  top_tool: string | null;
  top_score: number | null;
  candidates_count: number | null;
  last_run: string | null;
};

function legacyOverview(db: DatabaseSync): OverviewRow[] {
  return (db.prepare(LEGACY_BENCHMARK_OVERVIEW_SQL).all() as unknown as OverviewRow[])
    .filter((row) => row.top_tool !== null);
}

function asD1(db: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      const wrap = (params: unknown[]) => ({
        all: async () => ({ results: stmt.all(...(params as [])) as Record<string, unknown>[] }),
        first: async <T>() => (stmt.get(...(params as [])) as T | undefined) ?? null,
        run: async () => {
          stmt.run(...(params as []));
          return { success: true, meta: {} };
        },
      });
      return {
        bind(...params: unknown[]) {
          return wrap(params);
        },
        ...wrap([]),
      };
    },
  } as unknown as D1Database;
}

describe("benchmark overview query", () => {
  it("matches the legacy overview for unique timestamps, including a deleted top tool", async () => {
    const db = createBenchmarkDb(true);
    seedComparableData(db);

    const legacy = legacyOverview(db);
    const current = await getBenchmarkOverview(asD1(db));

    expect(current).toEqual([
      {
        scenario_id: "file-management",
        scenario_name: "File Management",
        top_tool: "BetaTool",
        top_score: 88,
        candidates_count: 3,
        last_run: "2026-06-01 00:00:03",
      },
      {
        // Latest rank=1 service was deleted, so the name comes from the previous
        // rank=1 row that still joins. The score stays on the newest rank=1 row.
        scenario_id: "web-search",
        scenario_name: "Web Search",
        top_tool: "AlphaTool",
        top_score: 99,
        candidates_count: 2,
        last_run: "2026-07-01 00:00:05",
      },
    ]);
    expect(current).toEqual(legacy.map((row) => ({
      scenario_id: row.scenario_id,
      scenario_name: row.scenario_name,
      top_tool: row.top_tool,
      top_score: row.top_score,
      candidates_count: row.candidates_count,
      last_run: row.last_run,
    })));
    expect(current.find((row) => row.scenario_id === "alpha-empty")).toBeUndefined();
  });

  it("breaks created_at ties by the greatest id", async () => {
    const db = createBenchmarkDb(true);
    db.prepare(
      `INSERT INTO benchmark_scenarios (id, name, description, category_match) VALUES ('tie', 'Tie', 'd', 'c')`,
    ).run();
    db.prepare(`INSERT INTO services (id, name) VALUES ('s1', 'OldTool'), ('s2', 'NewTool')`).run();
    const sameSecond = "2026-08-01 00:00:00";
    insertResult(db, { scenarioId: "tie", serviceId: "s1", score: 11, rank: 1, runVersion: "run-old", createdAt: sameSecond });
    insertResult(db, { scenarioId: "tie", serviceId: "s2", score: 77, rank: 1, runVersion: "run-new", createdAt: sameSecond });
    insertResult(db, { scenarioId: "tie", serviceId: "s1", score: 40, rank: 2, runVersion: "run-new", createdAt: sameSecond });

    const overview = await getBenchmarkOverview(asD1(db));
    expect(overview).toEqual([
      {
        scenario_id: "tie",
        scenario_name: "Tie",
        top_tool: "NewTool",
        top_score: 77,
        candidates_count: 2,
        last_run: sameSecond,
      },
    ]);
  });

  it("does not nest the latest-run lookup inside the candidate count", () => {
    expect(BENCHMARK_OVERVIEW_SQL).toContain("AS MATERIALIZED");
    expect(BENCHMARK_OVERVIEW_SQL).not.toContain("run_version = (SELECT run_version");

    const legacyDb = createBenchmarkDb(false);
    seedComparableData(legacyDb);
    const legacyPlan = explain(legacyDb, LEGACY_BENCHMARK_OVERVIEW_SQL);
    expect(hasNestedCorrelatedSubquery(legacyPlan)).toBe(true);
    expect(legacyPlan.some((row) => row.detail.includes("USE TEMP B-TREE FOR ORDER BY"))).toBe(true);

    const db = createBenchmarkDb(true);
    seedComparableData(db);
    const plan = explain(db, BENCHMARK_OVERVIEW_SQL);
    const details = plan.map((row) => row.detail).join("\n");

    expect(hasNestedCorrelatedSubquery(plan)).toBe(false);
    expect(details).toContain("MATERIALIZE latest_version");
    expect(details).toContain("idx_benchmark_results_scenario_created");
    expect(details).toContain("idx_benchmark_results_scenario_rank_created");
    expect(details).toContain("USING COVERING INDEX idx_benchmark_results_scenario_version (scenario_id=? AND run_version=?)");
    expect(details).not.toContain("USE TEMP B-TREE FOR ORDER BY");
    expect(details).not.toContain("SCAN benchmark_results");
  });
});

describe("benchmark leaderboard and rank queries", () => {
  it("reads only the latest run, in rank order, and seeks by index", async () => {
    const db = createBenchmarkDb(true);
    seedComparableData(db);
    db.prepare(
      `UPDATE benchmark_results SET dimension_scores = ? WHERE scenario_id = 'file-management' AND run_version = '2026-06-01' AND rank = 1`,
    ).run(JSON.stringify({
      availability: 1, installability: 2, responsiveness: 3, freshness: 4, popularity: 5, cost_efficiency: 6,
    }));

    const entries = await getScenarioLeaderboard(asD1(db), "file-management", 2);
    expect(entries.map((entry) => entry.service_id)).toEqual(["s2", "s3"]);
    expect(entries[0]).toMatchObject({ service_name: "BetaTool", overall_score: 88, rank: 1 });
    expect(entries[0].dimension_scores.availability).toBe(1);
    expect(await getScenarioLeaderboard(asD1(db), "alpha-empty", 10)).toEqual([]);

    const latestPlan = explain(db, LATEST_RUN_VERSION_SQL).map((row) => row.detail).join("\n");
    expect(latestPlan).toContain("idx_benchmark_results_scenario_created");
    expect(latestPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");

    const boardPlan = explain(db, SCENARIO_LEADERBOARD_SQL).map((row) => row.detail).join("\n");
    expect(boardPlan).toContain("idx_benchmark_results_scenario_version (scenario_id=? AND run_version=?)");
  });

  it("returns the newest rank for a service in a scenario", async () => {
    const db = createBenchmarkDb(true);
    seedComparableData(db);
    const rank = await getBenchmarkRankForService(asD1(db), "s1", "file-management");
    expect(rank).toEqual({ scenario: "file-management", rank: 3, score: 40 });
    expect(await getBenchmarkRankForService(asD1(db), "missing", "file-management")).toBeNull();

    const plan = explain(db, BENCHMARK_RANK_SQL).map((row) => row.detail).join("\n");
    expect(plan).toContain("idx_benchmark_results_service_scenario_created (service_id=? AND scenario_id=?)");
    expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
  });
});

describe("benchmark index migration", () => {
  it("is idempotent and mirrored in schema.sql", () => {
    const db = createBenchmarkDb(false);
    db.exec(MIGRATION_SQL);
    db.exec(MIGRATION_SQL);
    const names = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'benchmark_results' ORDER BY name`,
    ).all() as unknown as Array<{ name: string }>;
    expect(names.map((row) => row.name)).toEqual([
      "idx_benchmark_results_scenario_created",
      "idx_benchmark_results_scenario_rank_created",
      "idx_benchmark_results_scenario_version",
      "idx_benchmark_results_service_scenario_created",
      "idx_benchmark_scenario",
      "idx_benchmark_service",
      "sqlite_autoindex_benchmark_results_1",
    ]);

    for (const indexName of [
      "idx_benchmark_results_scenario_created",
      "idx_benchmark_results_scenario_rank_created",
      "idx_benchmark_results_scenario_version",
      "idx_benchmark_results_service_scenario_created",
    ]) {
      expect(SCHEMA_SQL).toContain(indexName);
      expect(MIGRATION_SQL).toContain("CREATE INDEX IF NOT EXISTS");
    }
  });
});
