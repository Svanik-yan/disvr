-- Stop benchmark reads from scanning every historical result row.
-- Apply on production with:
--   npx wrangler d1 execute disvr-db --remote --file=./migrations/0015_benchmark_indexes.sql
-- Each statement is idempotent. Building these indexes reads benchmark_results
-- once (thousands of rows, not hundreds of millions).

-- Latest run_version and MAX(created_at) per scenario. run_version is included
-- so the lookup is a covering index seek.
CREATE INDEX IF NOT EXISTS idx_benchmark_results_scenario_created
  ON benchmark_results(scenario_id, created_at DESC, id DESC, run_version);

-- Latest rank = 1 row (top score / top tool) without sorting every past winner.
CREATE INDEX IF NOT EXISTS idx_benchmark_results_scenario_rank_created
  ON benchmark_results(scenario_id, rank, created_at DESC, id DESC);

-- One scenario + run_version range, ordered by rank. service_id makes
-- COUNT(DISTINCT service_id) for that run a covering index scan.
CREATE INDEX IF NOT EXISTS idx_benchmark_results_scenario_version
  ON benchmark_results(scenario_id, run_version, rank, service_id);

-- Latest score for one service in one scenario.
CREATE INDEX IF NOT EXISTS idx_benchmark_results_service_scenario_created
  ON benchmark_results(service_id, scenario_id, created_at DESC, id DESC);
