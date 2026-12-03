import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import readline from "readline";
import { pool, query } from "./db";
import { logCollectionPricingAuditReport, getSessionPricesSqlCte, computeRoomStructuralBlocks, cleanMovieTitle } from "./revenue";

export interface CollectorJobOptions {
  runId?: string;
  movieExternalIds?: string[];
  limitSessionsPerMovie?: number;
  lookbackMinutes?: number;
  triggerSource?: "MANUAL" | "SCHEDULED" | "CRON" | "CLI";
  detailedSeatCapture?: boolean;
}

export interface CollectorJobResult {
  runId: string;
  status: string;
  moviesFound: number;
  sessionsAttempted: number;
  sessionsSuccessful: number;
  sessionsFailed: number;
  snapshotsCreated: number;
  errors: string[];
  durationMs: number;
  detailedSeatsCaptured?: boolean;
}

export interface ActiveRunProgress {
  run_id: string;
  status: string;
  current_movie: string;
  movies_total: number;
  movies_completed: number;
  sessions_found: number;
  sessions_attempted: number;
  sessions_completed: number;
  sessions_successful: number;
  sessions_failed: number;
  snapshots_created: number;
  current_session: string;
  started_at: string;
  elapsed_seconds: number;
  last_error: string | null;
}

let isCollectingGlobal = false;
let activeProgress: ActiveRunProgress | null = null;

export function getActiveProgress(): { isCollecting: boolean; progress: ActiveRunProgress | null } {
  return {
    isCollecting: isCollectingGlobal,
    progress: activeProgress,
  };
}

/**
 * Purges stale format_discovery_health records:
 * Deletes rows where last_success_at IS NULL AND last_failure_at < NOW() - INTERVAL '2 days'
 * (formats that have never succeeded and haven't had failure activity in >= 2 days).
 */
export async function cleanupStaleFormatDiscoveryHealth(): Promise<number> {
  try {
    const purgeRes = await query(
      `DELETE FROM format_discovery_health 
       WHERE last_success_at IS NULL 
         AND last_failure_at < NOW() - INTERVAL '2 days';`
    );
    const count = purgeRes.rowCount || 0;
    if (count > 0) {
      console.log(`[Format Health Purge] Purged ${count} stale format(s) from format_discovery_health (last_success_at IS NULL and last_failure_at < 2 days ago).`);
    }
    return count;
  } catch (err) {
    console.error("Failed to purge stale format_discovery_health records:", err);
    return 0;
  }
}

/**
 * Resets consecutive_failures to 0 in format_discovery_health for all formats
 * belonging to a movie (including any merged secondaries and title matches).
 * Called when tracking_enabled flips from false back to true for a movie,
 * ensuring old failure counts don't immediately re-trigger alerts upon re-release or re-tracking.
 */
export async function resetFormatDiscoveryFailuresForMovie(movieId: number, movieTitle?: string): Promise<number> {
  try {
    const res = await query(
      `UPDATE format_discovery_health
       SET consecutive_failures = 0
       WHERE format_external_id IN (
         SELECT external_id FROM movies 
         WHERE (id = $1 OR merged_into_movie_id = $1 OR id = (SELECT merged_into_movie_id FROM movies WHERE id = $1)) 
           AND external_id IS NOT NULL
       )
       OR (NULLIF($2::text, '') IS NOT NULL AND LOWER(TRIM(movie_title)) = LOWER(TRIM($2)))
       OR (NULLIF($2::text, '') IS NOT NULL AND LOWER(movie_title) LIKE LOWER($3));`,
      [movieId, movieTitle || "", `${movieTitle || ""}%`]
    );
    const count = res.rowCount || 0;
    if (count > 0) {
      console.log(`[Format Health] Reset consecutive_failures to 0 for ${count} format(s) of movie ID ${movieId} ("${movieTitle || ""}") on tracking re-enable.`);
    }
    return count;
  } catch (err) {
    console.error(`Failed to reset format discovery health for movie ID ${movieId}:`, err);
    return 0;
  }
}

export interface PreparedRun {
  runId: string;
  collectionRunDbId: number;
  targetIds: string[];
  startedAtIso: string;
  startTime: number;
  detailedSeatCapture: boolean;
}

export async function prepareCollectionRun(options: CollectorJobOptions = {}): Promise<PreparedRun | null> {
  // 1. Auto-recover stale runs: Mark any run in status 'RUNNING' that started more than 13 minutes ago as FAILED
  try {
    const staleRecoverRes = await query(
      `UPDATE collection_runs 
       SET status = 'FAILED', 
           completed_at = NOW(), 
           errors = '["Terminated due to timeout"]'::jsonb
       WHERE status = 'RUNNING' 
         AND started_at < NOW() - INTERVAL '13 minutes';`
    );
    if (staleRecoverRes.rowCount && staleRecoverRes.rowCount > 0) {
      console.log(`Auto-recovered ${staleRecoverRes.rowCount} stale running collection runs (elapsed > 13m).`);
    }
  } catch (err) {
    console.error("Failed to perform auto-recovery of stale runs:", err);
  }

  // 1b. Cleanup stale format_discovery_health records (formats that never succeeded and haven't been seen in >= 2 days)
  await cleanupStaleFormatDiscoveryHealth();

  // 2. Database-backed concurrency lock to prevent overlapping runs across different nodes/processes
  try {
    const activeCheck = await query<{ run_id: string; started_at: Date; elapsed_seconds: number }>(
      `SELECT run_id, started_at, EXTRACT(EPOCH FROM (NOW() - started_at)) AS elapsed_seconds 
       FROM collection_runs 
       WHERE status = 'RUNNING' 
       ORDER BY started_at ASC
       LIMIT 1;`
    );

    if (activeCheck.rows.length > 0) {
      const activeRun = activeCheck.rows[0];
      const elapsed = Number(activeRun.elapsed_seconds || 0);
      if (elapsed > 780) {
        console.warn(
          `Active run ${activeRun.run_id} has exceeded 13 minutes (${Math.round(elapsed)}s). Marking as FAILED due to timeout.`
        );
        await query(
          `UPDATE collection_runs 
           SET status = 'FAILED', 
               completed_at = NOW(), 
               errors = '["Terminated due to timeout"]'::jsonb 
           WHERE run_id = $1;`,
          [activeRun.run_id]
        );
        if (activeProgress?.run_id === activeRun.run_id) {
          isCollectingGlobal = false;
          activeProgress = null;
        }
      } else {
        console.warn(
          `Collection run requested while database run ${activeRun.run_id} is active (started at ${new Date(activeRun.started_at).toISOString()}, ${Math.round(elapsed)}s elapsed). Rejecting concurrent run.`
        );
        return null;
      }
    }
  } catch (err) {
    console.error("Database concurrency check failed. Proceeding with caution using in-memory lock only:", err);
  }

  if (isCollectingGlobal) {
    console.warn("Collection run requested while another is already active (in-memory lock). Rejecting concurrent run.");
    return null;
  }

  isCollectingGlobal = true;
  const startTime = Date.now();

  try {
    let targetIds = options.movieExternalIds;
    if (!targetIds || targetIds.length === 0) {
      const trackedRes = await query<{ external_id: string }>(
        `SELECT m.external_id FROM movies m
         LEFT JOIN movies parent ON m.merged_into_movie_id = parent.id
         WHERE COALESCE(parent.tracking_enabled, m.tracking_enabled) = true 
           AND (COALESCE(parent.tracking_end_date, m.tracking_end_date) IS NULL 
                OR COALESCE(parent.tracking_end_date, m.tracking_end_date) >= TO_CHAR((NOW() AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD')::date);`
      );
      targetIds = trackedRes.rows.map((r) => r.external_id);
    } else {
      // Even if external IDs were explicitly provided, filter out any whose tracking has ended
      const trackedRes = await query<{ external_id: string }>(
        `SELECT m.external_id FROM movies m
         LEFT JOIN movies parent ON m.merged_into_movie_id = parent.id
         WHERE m.external_id = ANY($1::text[])
           AND COALESCE(parent.tracking_enabled, m.tracking_enabled) = true 
           AND (COALESCE(parent.tracking_end_date, m.tracking_end_date) IS NULL 
                OR COALESCE(parent.tracking_end_date, m.tracking_end_date) >= TO_CHAR((NOW() AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD')::date);`,
        [targetIds]
      );
      targetIds = trackedRes.rows.map((r) => r.external_id);
    }

    // Split-speed collection (Option B): Determine if this run should capture detailed seat states
    let detailedSeatCapture = options.detailedSeatCapture;
    if (detailedSeatCapture === undefined) {
      try {
        const lastDetailedRes = await query<{ id: number; started_at: Date }>(
          `SELECT id, started_at FROM collection_runs 
           WHERE detailed_seats_captured = true AND status = 'SUCCESS' 
           ORDER BY started_at DESC LIMIT 1;`
        );
        if (lastDetailedRes.rows.length === 0) {
          detailedSeatCapture = true;
        } else {
          const lastDetailed = lastDetailedRes.rows[0];
          const elapsedMins = (Date.now() - new Date(lastDetailed.started_at).getTime()) / 60000;
          const runsSinceRes = await query<{ count: string }>(
            `SELECT COUNT(*) as count FROM collection_runs 
             WHERE status = 'SUCCESS' AND id > $1;`,
            [lastDetailed.id]
          );
          const runsSince = parseInt(runsSinceRes.rows[0]?.count || "0", 10);
          // Run detailed capture every 6th run (~every 2 hours) or if >= 110 minutes have elapsed
          if (runsSince >= 5 || elapsedMins >= 110) {
            detailedSeatCapture = true;
          } else {
            detailedSeatCapture = false;
          }
        }
      } catch (err) {
        console.warn("Could not determine previous detailed capture status from DB. Defaulting to true:", err);
        detailedSeatCapture = true;
      }
    }

    if (targetIds.length === 0) {
      console.log("No movies currently have tracking enabled. Run finished early.");
      isCollectingGlobal = false;
      activeProgress = null;

      // Save an early-finish run record in the database so telemetry remains correct
      const startedAtIso = new Date().toISOString();
      const triggerSource = options.triggerSource || "SCHEDULED";
      const runInsertRes = await query<{ id: number }>(
        `INSERT INTO collection_runs (
          run_id, started_at, completed_at, status, movies_found, sessions_found,
          sessions_attempted, sessions_successful, sessions_failed,
          snapshots_created, errors, collector_version, trigger_source, detailed_seats_captured
        ) VALUES ($1, $2, $2, 'SUCCESS', 0, 0, 0, 0, 0, 0, '["No tracked movies configured."]'::jsonb, '2.0.0', $3, $4)
        RETURNING id;`,
        [`run-temp-${Date.now()}`, startedAtIso, triggerSource, detailedSeatCapture]
      );
      const collectionRunDbId = runInsertRes.rows[0].id;
      const runId = options.runId || `run-${collectionRunDbId}`;
      await query(`UPDATE collection_runs SET run_id = $1 WHERE id = $2;`, [runId, collectionRunDbId]);

      return {
        runId,
        collectionRunDbId,
        targetIds: [],
        startedAtIso,
        startTime,
        detailedSeatCapture
      };
    }

    const startedAtIso = new Date().toISOString();
    const triggerSource = options.triggerSource || "SCHEDULED";
    const runInsertRes = await query<{ id: number }>(
      `INSERT INTO collection_runs (
        run_id, started_at, status, movies_found, sessions_found,
        sessions_attempted, sessions_successful, sessions_failed,
        snapshots_created, errors, collector_version, trigger_source, detailed_seats_captured
      ) VALUES ($1, $2, 'RUNNING', 0, 0, 0, 0, 0, 0, '[]'::jsonb, '2.0.0', $3, $4)
      RETURNING id;`,
      [`run-temp-${Date.now()}`, startedAtIso, triggerSource, detailedSeatCapture]
    );
    const collectionRunDbId = runInsertRes.rows[0].id;
    const runId = options.runId || `run-${collectionRunDbId}`;

    await query(`UPDATE collection_runs SET run_id = $1 WHERE id = $2;`, [runId, collectionRunDbId]);

    activeProgress = {
      run_id: runId,
      status: "RUNNING",
      current_movie: "Initializing Python Collector",
      movies_total: targetIds.length,
      movies_completed: 0,
      sessions_found: 0,
      sessions_attempted: 0,
      sessions_completed: 0,
      sessions_successful: 0,
      sessions_failed: 0,
      snapshots_created: 0,
      current_session: "",
      started_at: startedAtIso,
      elapsed_seconds: 0,
      last_error: null,
    };

    return {
      runId,
      collectionRunDbId,
      targetIds,
      startedAtIso,
      startTime,
      detailedSeatCapture
    };
  } catch (err) {
    isCollectingGlobal = false;
    activeProgress = null;
    throw err;
  }
}

export async function executeCollectionRunFromPrepared(
  prepared: PreparedRun,
  options: CollectorJobOptions = {}
): Promise<CollectorJobResult> {
  const { runId, collectionRunDbId, targetIds, startedAtIso, startTime } = prepared;
  let knownSessionsFile: string | null = null;
  let movieEndDatesFile: string | null = null;

  try {
    // 2. Build Python process CLI arguments
    const args = ["nos_collector_job.py", "--run-id", runId];
    if (targetIds.length > 0) {
      args.push("--movie-ids", ...targetIds);
    }
    if (options.limitSessionsPerMovie) {
      args.push("--limit-sessions", String(options.limitSessionsPerMovie));
    }
    args.push("--lookback-minutes", String(options.lookbackMinutes || 30));

    // Query tracked movies from DB to pass to Python collector for targeted opening-day presale collection
    try {
      const trackedRes = await query<{ external_id: string }>(
        `SELECT m.external_id FROM movies m
         LEFT JOIN movies parent ON m.merged_into_movie_id = parent.id
         WHERE COALESCE(parent.tracking_enabled, m.tracking_enabled) = true 
           AND (COALESCE(parent.tracking_end_date, m.tracking_end_date) IS NULL 
                OR COALESCE(parent.tracking_end_date, m.tracking_end_date) >= TO_CHAR((NOW() AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD')::date);`
      );
      const trackedUuids = trackedRes.rows.map((r) => r.external_id).filter(Boolean);
      if (trackedUuids.length > 0) {
        args.push("--tracked-movie-ids", ...trackedUuids);
      }
    } catch (trErr) {
      console.warn("Could not query tracked movie IDs from DB:", trErr);
    }

    // Query movie tracking_end_date mappings to supply to Python collector
    try {
      const endDatesRes = await query<{ external_id: string; tracking_end_date: string }>(
        `SELECT m.external_id, COALESCE(parent.tracking_end_date, m.tracking_end_date)::text as tracking_end_date
         FROM movies m
         LEFT JOIN movies parent ON m.merged_into_movie_id = parent.id
         WHERE COALESCE(parent.tracking_end_date, m.tracking_end_date) IS NOT NULL;`
      );
      if (endDatesRes.rows.length > 0) {
        const endDatesMap: Record<string, string> = {};
        for (const row of endDatesRes.rows) {
          if (row.external_id && row.tracking_end_date) {
            endDatesMap[row.external_id] = String(row.tracking_end_date).slice(0, 10);
          }
        }
        const tmpDatesPath = path.join(os.tmpdir(), `movie_end_dates_${runId}.json`);
        await fs.promises.writeFile(tmpDatesPath, JSON.stringify(endDatesMap));
        movieEndDatesFile = tmpDatesPath;
        args.push("--movie-end-dates-file", tmpDatesPath);
      }
    } catch (edErr) {
      console.warn("Could not query movie end dates from DB:", edErr);
    }

    // Pre-fetch sessions that already have ticket prices to avoid redundant NOS API calls
    try {
      const knownSessionsRes = await query<{ external_session_id: string }>(
        `SELECT DISTINCT s.external_session_id 
         FROM sessions s 
         JOIN session_ticket_prices stp ON stp.session_id = s.id 
         JOIN movies m ON s.movie_id = m.id
         LEFT JOIN movies parent ON m.merged_into_movie_id = parent.id
         WHERE s.external_session_id IS NOT NULL
           AND COALESCE(parent.tracking_enabled, m.tracking_enabled) = true
           AND (COALESCE(parent.tracking_end_date, m.tracking_end_date) IS NULL 
                OR COALESCE(parent.tracking_end_date, m.tracking_end_date) >= COALESCE(NULLIF(s.operational_date, ''), TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD'))::date);`
      );
      const knownUuids = knownSessionsRes.rows.map((r) => r.external_session_id).filter(Boolean);
      if (knownUuids.length > 0) {
        const tmpPath = path.join(os.tmpdir(), `known_ticket_sessions_${runId}.json`);
        await fs.promises.writeFile(tmpPath, JSON.stringify(knownUuids));
        knownSessionsFile = tmpPath;
        args.push("--known-ticket-sessions-file", tmpPath);
      }
    } catch (knownErr) {
      console.warn("Could not pre-fetch known ticket sessions from DB:", knownErr);
    }

    // 3. Spawn Python process and parse line-by-line streaming JSON progress/sessions with 13-minute timeout protection
    let finalPayload: any = null;
    let stderrOutput = "";
    let incrementalSnapshotsCount = 0;
    const sessionWritePromises: Promise<void>[] = [];
    const TIMEOUT_MS = 780000; // 13 minutes (780 seconds)

    await new Promise<void>((resolve, reject) => {
      const py = spawn("python3", args, { cwd: process.cwd() });
      let isSettled = false;

      const timeoutTimer = setTimeout(() => {
        if (!isSettled) {
          isSettled = true;
          console.warn(`Collection run ${runId} exceeded 13 minutes. Terminating child process.`);
          py.kill("SIGTERM");
          setTimeout(() => {
            try { py.kill("SIGKILL"); } catch {}
          }, 3000);
          reject(new Error("Terminated due to timeout"));
        }
      }, TIMEOUT_MS);

      const rl = readline.createInterface({ input: py.stdout });

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.type === "session" && parsed.data) {
            // Incrementally write individual session snapshot to PostgreSQL immediately
            const writePromise = persistSingleSession(collectionRunDbId, parsed.data, prepared.detailedSeatCapture)
              .then((didPersist) => {
                if (didPersist) {
                  incrementalSnapshotsCount++;
                }
              })
              .catch((err) => {
                console.error("Error persisting incremental session:", err);
              });
            sessionWritePromises.push(writePromise);
          } else if (parsed.type === "movie_schedule_success" && parsed.data) {
            const mData = parsed.data;
            const cleanT = cleanMovieTitle(mData.title) || mData.title;
            query(
              `UPDATE movies SET 
                 last_schedule_discovery_success_at = NOW(),
                 updated_at = NOW()
               WHERE external_id = $1 OR LOWER(title) = LOWER($2);`,
              [mData.external_id, cleanT]
            ).catch((e) => console.error("Error updating last_schedule_discovery_success_at:", e));

            const formatId = mData.format_external_id || mData.external_id;
            const displayTitle = mData.display_title || mData.title;
            query(
              `INSERT INTO format_discovery_health (format_external_id, movie_title, consecutive_failures, last_success_at)
               VALUES ($1, $2, 0, NOW())
               ON CONFLICT (format_external_id) DO UPDATE SET
                 consecutive_failures = 0,
                 last_success_at = NOW(),
                 movie_title = EXCLUDED.movie_title;`,
              [formatId, displayTitle]
            ).catch((e) => console.error("Error updating format_discovery_health on success:", e));
          } else if (parsed.type === "movie_schedule_failure" && parsed.data) {
            const mData = parsed.data;
            const formatId = mData.format_external_id;
            const displayTitle = mData.movie_title;
            const detail = mData.detail || "Schedule discovery failed";
            query(
              `INSERT INTO format_discovery_health (format_external_id, movie_title, consecutive_failures, last_failure_at, last_failure_detail)
               VALUES ($1, $2, 1, NOW(), $3)
               ON CONFLICT (format_external_id) DO UPDATE SET
                 consecutive_failures = format_discovery_health.consecutive_failures + 1,
                 last_failure_at = NOW(),
                 last_failure_detail = EXCLUDED.last_failure_detail,
                 movie_title = COALESCE(EXCLUDED.movie_title, format_discovery_health.movie_title);`,
              [formatId, displayTitle, detail]
            ).catch((e) => console.error("Error updating format_discovery_health on failure:", e));
          } else if (parsed.type === "movie_schedule_skipped" && parsed.data) {
            const mData = parsed.data;
            const formatId = mData.format_external_id || mData.external_id;
            const displayTitle = mData.movie_title || mData.display_title || mData.title;
            query(
              `INSERT INTO format_discovery_health (format_external_id, movie_title, consecutive_failures, last_failure_detail)
               VALUES ($1, $2, 0, 'Skipped: no sessions available for this format')
               ON CONFLICT (format_external_id) DO UPDATE SET
                 consecutive_failures = 0,
                 last_failure_detail = 'Skipped: no sessions available for this format',
                 movie_title = COALESCE(EXCLUDED.movie_title, format_discovery_health.movie_title);`,
              [formatId, displayTitle]
            ).catch((e) => console.error("Error updating format_discovery_health on skip:", e));
          } else if (parsed.type === "progress" && parsed.data) {
            const data = parsed.data;
            activeProgress = {
              run_id: data.run_id || runId,
              status: data.status || "RUNNING",
              current_movie: data.current_movie || "",
              movies_total: data.movies_total || 0,
              movies_completed: data.movies_completed || 0,
              sessions_found: data.sessions_found || 0,
              sessions_attempted: data.sessions_attempted || 0,
              sessions_completed: data.sessions_completed || 0,
              sessions_successful: data.sessions_successful || 0,
              sessions_failed: data.sessions_failed || 0,
              snapshots_created: data.snapshots_created || 0,
              current_session: data.current_session || "",
              started_at: data.started_at || startedAtIso,
              elapsed_seconds: data.elapsed_seconds || 0,
              last_error: data.last_error || null,
            };

            // Non-blocking update to collection_runs row
            query(
              `UPDATE collection_runs SET
                movies_found = $1,
                sessions_found = $2,
                sessions_attempted = $3,
                sessions_successful = $4,
                sessions_failed = $5,
                snapshots_created = $6
               WHERE id = $7;`,
              [
                data.movies_total || 0,
                data.sessions_found || 0,
                data.sessions_attempted || 0,
                data.sessions_successful || 0,
                data.sessions_failed || 0,
                data.snapshots_created || 0,
                collectionRunDbId,
              ]
            ).catch((e) => console.error("Error updating progress in DB:", e));
          } else if (parsed.type === "final") {
            finalPayload = parsed;
          }
        } catch {
          // Non-JSON stdout line
        }
      });

      py.stderr.on("data", (data) => {
        stderrOutput += data.toString();
      });

      py.on("close", (code) => {
        clearTimeout(timeoutTimer);
        if (isSettled) return;
        isSettled = true;

        if (code !== 0 && !finalPayload) {
          reject(new Error(`Python collector process exited with code ${code}: ${stderrOutput}`));
        } else {
          resolve();
        }
      });
    });

    if (!finalPayload) {
      throw new Error(`Python collector process did not return a valid final payload. Stderr: ${stderrOutput.slice(0, 300)}`);
    }

    // Wait for all incremental session writes to finish flushing to Postgres
    await Promise.all(sessionWritePromises);

    return await persistCollectionPayload(prepared, finalPayload, incrementalSnapshotsCount);
  } catch (err: any) {
    isCollectingGlobal = false;
    activeProgress = null;
    console.error("Collection run failed with error:", err);
    try {
      const isTimeout = String(err.message || err).includes("Terminated due to timeout") || String(err.message || err).includes("timeout");
      const errMsg = isTimeout ? "Terminated due to timeout" : (err.message || String(err));
      const errJson = JSON.stringify([errMsg]);
      await query(
        `UPDATE collection_runs SET status = 'FAILED', completed_at = NOW(), errors = $1::jsonb WHERE id = $2;`,
        [errJson, collectionRunDbId]
      );
    } catch (dbErr) {
      console.error("Failed to mark collection_run as FAILED in database:", dbErr);
    }
    throw err;
  } finally {
    if (knownSessionsFile) {
      fs.promises.unlink(knownSessionsFile).catch(() => {});
    }
    if (movieEndDatesFile) {
      fs.promises.unlink(movieEndDatesFile).catch(() => {});
    }
  }
}

/**
 * 6:00 AM Lisbon Cutoff: Subtract 6 hours from timestamp, format in Europe/Lisbon (YYYY-MM-DD)
 */
export function getOperationalDateStr(date: Date = new Date()): string {
  const shifted = new Date(date.getTime() - 6 * 60 * 60 * 1000);
  return shifted.toLocaleDateString("en-CA", { timeZone: "Europe/Lisbon" });
}

/**
 * Persists a single scraped session with movie, cinema, room, session,
 * immutable seat_snapshot, seat_states, transitions, and ticket prices in an atomic transaction.
 */
export async function persistSingleSession(
  collectionRunDbId: number,
  item: any,
  shouldCaptureDetailed: boolean = true
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const m = item.movie;
    const c = item.cinema;
    const r = item.room;
    const s = item.session;
    const snap = item.snapshot;

    // 1. Resolve and update movie row by external_id (or title), resolving canonical ID for session persistence
    const cleanedTitle = cleanMovieTitle(m.title) || m.title;

    // Check if this specific external_id or title already exists in DB
    const movieRow = await client.query<{ id: number; merged_into_movie_id: number | null; tracking_enabled: boolean }>(
      `SELECT id, merged_into_movie_id, tracking_enabled FROM movies 
       WHERE external_id = $1 
       LIMIT 1;`,
      [m.external_id]
    );

    let canonicalMovieId: number;

    if (movieRow.rows.length > 0) {
      const row = movieRow.rows[0];
      await client.query(
        `UPDATE movies SET 
           title = $1,
           poster_url = COALESCE(NULLIF($2, ''), poster_url),
           duration = COALESCE($3, duration),
           age_rating = COALESCE($4, age_rating),
           last_schedule_discovery_success_at = NOW(),
           updated_at = NOW()
         WHERE id = $5;`,
        [cleanedTitle, m.poster_url, m.duration, m.age_rating, row.id]
      );
      // Resolve canonical ID if merged_into_movie_id is set
      canonicalMovieId = row.merged_into_movie_id || row.id;
    } else {
      // Check if there is an existing canonical movie with the same cleaned title
      const canonicalMatch = await client.query<{ id: number; tracking_enabled: boolean; tracking_end_date: string | null }>(
        `SELECT id, tracking_enabled, tracking_end_date FROM movies 
         WHERE LOWER(title) = LOWER($1) AND merged_into_movie_id IS NULL 
         ORDER BY id ASC LIMIT 1;`,
        [cleanedTitle]
      );

      if (canonicalMatch.rows.length > 0) {
        const canonical = canonicalMatch.rows[0];
        await client.query(
          `INSERT INTO movies (external_id, title, poster_url, duration, age_rating, release_date, tracking_enabled, tracking_end_date, merged_into_movie_id, last_schedule_discovery_success_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW());`,
          [m.external_id, cleanedTitle, m.poster_url, m.duration, m.age_rating, m.release_date, canonical.tracking_enabled, canonical.tracking_end_date, canonical.id]
        );
        canonicalMovieId = canonical.id;
      } else {
        const newMovieRes = await client.query<{ id: number }>(
          `INSERT INTO movies (external_id, title, poster_url, duration, age_rating, release_date, last_schedule_discovery_success_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
           RETURNING id;`,
          [m.external_id, cleanedTitle, m.poster_url, m.duration, m.age_rating, m.release_date]
        );
        canonicalMovieId = newMovieRes.rows[0].id;
      }
    }

    // 1.5 Strict enforcement: Verify tracking status of canonical movie before recording snapshots
    const canonicalTrackRes = await client.query<{ tracking_enabled: boolean; tracking_end_date: string | null }>(
      `SELECT tracking_enabled, tracking_end_date FROM movies WHERE id = $1;`,
      [canonicalMovieId]
    );
    const canonicalTrack = canonicalTrackRes.rows[0];
    const sessionOpDate = s.operational_date || getOperationalDateStr();
    if (canonicalTrack) {
      if (!canonicalTrack.tracking_enabled) {
        await client.query("COMMIT");
        return false;
      }
      if (canonicalTrack.tracking_end_date) {
        const endDateStr = String(canonicalTrack.tracking_end_date).slice(0, 10);
        if (endDateStr < sessionOpDate) {
          // Operational date has moved beyond tracking_end_date. Skip saving session and snapshots.
          await client.query("COMMIT");
          return false;
        }
      }
    }

    // 2. Upsert cinema
    const cinemaRes = await client.query<{ id: number }>(
      `INSERT INTO cinemas (external_id, name, city, region, latitude, longitude, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (external_id) DO UPDATE SET
         name = EXCLUDED.name,
         city = COALESCE(EXCLUDED.city, cinemas.city),
         region = COALESCE(EXCLUDED.region, cinemas.region),
         updated_at = NOW()
       RETURNING id;`,
      [c.external_id, c.name, c.city, c.region, c.latitude, c.longitude]
    );
    const cinemaId = cinemaRes.rows[0].id;

    // 3. Upsert room
    const roomRes = await client.query<{ id: number }>(
      `INSERT INTO rooms (cinema_id, external_id, name, capacity, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (external_id) DO UPDATE SET
         cinema_id = EXCLUDED.cinema_id,
         name = EXCLUDED.name,
         capacity = GREATEST(rooms.capacity, EXCLUDED.capacity),
         updated_at = NOW()
       RETURNING id;`,
      [cinemaId, r.external_id, r.name, r.capacity]
    );
    const roomId = roomRes.rows[0].id;

    // 4. Upsert session
    let safeStartsAt: string | null = null;
    try {
      if (s.starts_at) {
        safeStartsAt = new Date(s.starts_at).toISOString();
      }
    } catch {
      safeStartsAt = new Date().toISOString();
    }

    const sessionRes = await client.query<{ id: number }>(
      `INSERT INTO sessions (movie_id, cinema_id, room_id, external_session_id, starts_at, operational_date, format, description, active, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, NOW())
       ON CONFLICT (external_session_id) DO UPDATE SET
         movie_id = EXCLUDED.movie_id,
         cinema_id = EXCLUDED.cinema_id,
         room_id = EXCLUDED.room_id,
         starts_at = COALESCE(EXCLUDED.starts_at, sessions.starts_at),
         operational_date = COALESCE(EXCLUDED.operational_date, sessions.operational_date),
         format = COALESCE(EXCLUDED.format, sessions.format),
         active = true,
         updated_at = NOW()
       RETURNING id;`,
      [canonicalMovieId, cinemaId, roomId, s.external_session_id, safeStartsAt, s.operational_date, s.format, s.description]
    );
    const sessionId = sessionRes.rows[0].id;

    // 5. Find previous snapshot to compute physical seat transitions (only needed if detailed seat capture is active)
    let prevSeatStatesMap: Map<string, string> = new Map();
    let prevSnapshotId: number | null = null;
    let prevCollectedAt: Date | null = null;

    if (shouldCaptureDetailed) {
      const prevSnapRes = await client.query<{ id: number; collected_at: Date }>(
        `SELECT id, collected_at FROM seat_snapshots 
         WHERE session_id = $1 
         ORDER BY collected_at DESC LIMIT 1;`,
        [sessionId]
      );

      if (prevSnapRes.rows.length > 0) {
        prevSnapshotId = prevSnapRes.rows[0].id;
        prevCollectedAt = prevSnapRes.rows[0].collected_at;

        const prevStatesRes = await client.query<{ stable_seat_key: string; state: string }>(
          `SELECT rs.stable_seat_key, st.state 
           FROM seat_states st
           JOIN room_seats rs ON rs.id = st.room_seat_id
           WHERE st.snapshot_id = $1;`,
          [prevSnapshotId]
        );
        for (const row of prevStatesRes.rows) {
          prevSeatStatesMap.set(row.stable_seat_key, row.state);
        }
      }
    }

    // 6. Insert immutable seat_snapshots record (Every run: feeds 20-min fresh revenue/admissions)
    const snapRes = await client.query<{ id: number }>(
      `INSERT INTO seat_snapshots (
        session_id, collected_at, total_seats, sellable_seats, available_seats,
        unavailable_seats, safety_seats, unknown_seats, occupancy_proxy,
        invariant_valid, source, collector_version, collection_run_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING id;`,
      [
        sessionId,
        snap.collected_at,
        snap.total_seats,
        snap.sellable_seats,
        snap.available_seats,
        snap.unavailable_seats,
        snap.safety_seats,
        snap.unknown_seats,
        snap.occupancy_proxy,
        snap.invariant_valid,
        snap.source || "NOS",
        snap.collector_version || "2.0.0",
        collectionRunDbId,
      ]
    );
    const snapshotDbId = snapRes.rows[0].id;

    // 7 & 8: Detailed Physical Seat Capture (Run every 6th cycle / ~2 hours; skipped in lightweight runs)
    if (shouldCaptureDetailed) {
      // 7. Bulk upsert room_seats layouts and insert dynamic seat_states
      const seats = snap.seats || [];
      const CHUNK_SIZE = 100;
      const roomUuid = r.external_id || snap.room_uuid || "";

      // 7a. Upsert room_seats for every seat in this snapshot (keeping static layout learning current)
      for (let i = 0; i < seats.length; i += CHUNK_SIZE) {
        const chunk = seats.slice(i, i + CHUNK_SIZE);
        const roomSeatPlaceholders: string[] = [];
        const roomSeatValues: any[] = [];
        let rsIdx = 1;

        for (const seat of chunk) {
          const seatRoomUuid = seat.theater_room_uuid || roomUuid;
          roomSeatPlaceholders.push(
            `($${rsIdx}, $${rsIdx + 1}, $${rsIdx + 2}, $${rsIdx + 3}, $${rsIdx + 4}, $${rsIdx + 5}, $${rsIdx + 6}, $${rsIdx + 7}, $${rsIdx + 8}, $${rsIdx + 9}, $${rsIdx + 10}, NOW(), NOW())`
          );
          roomSeatValues.push(
            seatRoomUuid,
            seat.stable_seat_key,
            seat.queue || null,
            seat.row !== undefined && seat.row !== null ? Number(seat.row) : null,
            seat.col !== undefined && seat.col !== null ? Number(seat.col) : null,
            seat.seat_number !== undefined && seat.seat_number !== null ? Number(seat.seat_number) : null,
            Boolean(seat.is_premium),
            Boolean(seat.is_vip),
            Boolean(seat.is_love_seat),
            Boolean(seat.is_handicapped),
            Boolean(seat.is_safety_seat)
          );
          rsIdx += 11;
        }

        const seatIdMap = new Map<string, number>();

        if (roomSeatValues.length > 0) {
          const roomSeatsUpsertSQL = `
            INSERT INTO room_seats (
              theater_room_uuid, stable_seat_key, queue, row_num, col_num, seat_number,
              is_premium, is_vip, is_love_seat, is_handicapped, is_safety_seat,
              first_seen_at, last_seen_at
            ) VALUES ${roomSeatPlaceholders.join(", ")}
            ON CONFLICT (theater_room_uuid, stable_seat_key) DO UPDATE SET
              last_seen_at = EXCLUDED.last_seen_at
            RETURNING id, stable_seat_key;
          `;
          const rsUpsertRes = await client.query<{ id: string | number; stable_seat_key: string }>(roomSeatsUpsertSQL, roomSeatValues);
          for (const row of rsUpsertRes.rows) {
            seatIdMap.set(row.stable_seat_key, Number(row.id));
          }
        }

        // 7b. Insert seat_states using snapshot_id, session_id, is_seat, is_available, state, room_seat_id
        const statePlaceholders: string[] = [];
        const stateValues: any[] = [];
        let sIdx = 1;

        for (const seat of chunk) {
          const roomSeatId = seatIdMap.get(seat.stable_seat_key) || null;
          statePlaceholders.push(
            `($${sIdx}, $${sIdx + 1}, $${sIdx + 2}, $${sIdx + 3}, $${sIdx + 4}, $${sIdx + 5})`
          );
          stateValues.push(
            snapshotDbId,
            sessionId,
            Boolean(seat.is_seat),
            Boolean(seat.is_available),
            seat.state,
            roomSeatId
          );
          sIdx += 6;
        }

        if (stateValues.length > 0) {
          const seatInsertSQL = `
            INSERT INTO seat_states (
              snapshot_id, session_id, is_seat, is_available, state, room_seat_id
            ) VALUES ${statePlaceholders.join(", ")};
          `;
          await client.query(seatInsertSQL, stateValues);
        }

        // Delete previous snapshot's seat_states (keeping only first and latest)
        // We keep the first snapshot by checking if there's an earlier one
        const isFirstSnapshotRes = await client.query<{ count: string }>(
          `SELECT COUNT(*) as count FROM seat_snapshots WHERE session_id = $1 AND collected_at < $2;`,
          [sessionId, snap.collected_at]
        );
        const isFirstSnapshot = parseInt(isFirstSnapshotRes.rows[0]?.count || "0", 10) === 0;

        if (prevSnapshotId && !isFirstSnapshot) {
          // Delete the previous snapshot's seat_states - we only keep first and last
          await client.query(
            `DELETE FROM seat_states WHERE snapshot_id = $1;`,
            [prevSnapshotId]
          );
        }
      }

      // 8. Compute and persist seat transitions if previous snapshot existed
      // Note: detailed_transitions is written but never read - write empty array to save space
      if (prevSnapshotId && prevCollectedAt) {
        const currCollectedAt = new Date(snap.collected_at);
        const deltaMs = Math.max(1, currCollectedAt.getTime() - new Date(prevCollectedAt).getTime());
        const deltaHours = deltaMs / (1000 * 60 * 60);

        let newlyUnavailable = 0;
        let newlyAvailable = 0;
        let newlySafety = 0;
        let otherChanges = 0;
        const transitionEvents: any[] = [];

        for (const seat of seats) {
          const prevState = prevSeatStatesMap.get(seat.stable_seat_key);
          const currState = seat.state;

          if (prevState && prevState !== currState) {
            transitionEvents.push({
              seat_key: seat.stable_seat_key,
              from_state: prevState,
              to_state: currState,
              queue: seat.queue,
              row: seat.row,
              col: seat.col,
              number: seat.seat_number,
            });

            if (prevState === "AVAILABLE" && (currState === "UNAVAILABLE" || currState === "OCCUPIED")) {
              newlyUnavailable++;
            } else if ((prevState === "UNAVAILABLE" || prevState === "OCCUPIED" || prevState === "SAFETY") && currState === "AVAILABLE") {
              newlyAvailable++;
            } else if (currState === "SAFETY" && prevState !== "SAFETY") {
              newlySafety++;
            } else {
              otherChanges++;
            }
          }
        }

        const velocityProxy = deltaHours > 0 ? newlyUnavailable / deltaHours : 0;

        await client.query(
          `INSERT INTO seat_transitions (
            session_id, prev_snapshot_id, curr_snapshot_id, transition_timestamp,
            delta_time_hours, newly_unavailable, newly_available, newly_safety,
            other_state_changes, sales_velocity_proxy, detailed_transitions
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11);`,
          [
            sessionId,
            prevSnapshotId,
            snapshotDbId,
            snap.collected_at,
            deltaHours,
            newlyUnavailable,
            newlyAvailable,
            newlySafety,
            otherChanges,
            velocityProxy,
            '[]',  // detailed_transitions is never read; write empty array to save space
          ]
        );
      }

      // Update seats_last_captured_at on session to reflect this detailed physical capture
      await client.query(
        `UPDATE sessions SET seats_last_captured_at = NOW() WHERE id = $1;`,
        [sessionId]
      );
    }

    // 9. Insert ticket prices (Only once per session, or if price changes occur)
    const prices = snap.ticket_prices || [];
    if (prices.length > 0) {
      const existingPricesRes = await client.query<{ ticket_type: string; raw_price: string; seats_count: number }>(
        `SELECT ticket_type, raw_price, seats_count FROM session_ticket_prices WHERE session_id = $1;`,
        [sessionId]
      );

      let needsInsert = false;
      if (existingPricesRes.rows.length === 0) {
        needsInsert = true;
      } else {
        const existingMap = new Map<string, { raw_price: number; seats_count: number }>();
        for (const row of existingPricesRes.rows) {
          existingMap.set(row.ticket_type, {
            raw_price: Number(row.raw_price),
            seats_count: Number(row.seats_count || 1),
          });
        }

        for (const tp of prices) {
          const existing = existingMap.get(tp.ticket_type);
          const incomingRaw = Number(tp.raw_price !== undefined ? tp.raw_price : tp.price);
          const incomingSeats = Math.max(1, Number(tp.seats_count || 1));
          if (!existing || existing.raw_price !== incomingRaw || existing.seats_count !== incomingSeats) {
            needsInsert = true;
            break;
          }
        }
      }

      if (needsInsert) {
        for (const tp of prices) {
          const seatsCount = Math.max(1, Number(tp.seats_count || 1));
          const rawPrice = Number(tp.raw_price !== undefined ? tp.raw_price : tp.price);
          const normalizedPrice = Number((rawPrice / seatsCount).toFixed(2));
          const isDefault = Boolean(tp.is_default);

          await client.query(
            `INSERT INTO session_ticket_prices (session_id, collected_at, ticket_type, price, seats_count, raw_price, is_default, source)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8);`,
            [sessionId, snap.collected_at, tp.ticket_type, normalizedPrice, seatsCount, rawPrice, isDefault, "NOS"]
          );
        }
      }
    }

    await client.query("COMMIT");
    return true;
  } catch (sessionErr) {
    await client.query("ROLLBACK");
    console.error("Error persisting session data:", sessionErr);
    throw sessionErr;
  } finally {
    client.release();
  }
}

export async function persistCollectionPayload(
  prepared: PreparedRun,
  finalPayload: any,
  incrementalSnapshotsCount: number = 0
): Promise<CollectorJobResult> {
  const { runId, collectionRunDbId, targetIds, startTime } = prepared;
  isCollectingGlobal = true; // Ensure the global concurrency lock is set when persisting directly

  try {
    const runMeta = finalPayload.run || {};
    const sessionsData: any[] = finalPayload.sessions || [];

    let snapshotsCreatedCount = incrementalSnapshotsCount;

    // 4. Persist any collected session snapshots that weren't streamed incrementally
    if (sessionsData.length > 0) {
      const DB_CONCURRENCY = 5;
      const sessionQueue = [...sessionsData];

      const worker = async () => {
        while (sessionQueue.length > 0) {
          const item = sessionQueue.shift();
          if (!item) break;

          try {
            const didPersist = await persistSingleSession(collectionRunDbId, item, prepared.detailedSeatCapture);
            if (didPersist) {
              snapshotsCreatedCount++;
            }
          } catch (sessionErr) {
            runMeta.errors = runMeta.errors || [];
            runMeta.errors.push(String(sessionErr));
          }
        }
      };

      const workers = Array.from({ length: Math.min(DB_CONCURRENCY, sessionQueue.length || 1) }, () => worker());
      await Promise.all(workers);
    }

    // 4j. Generate movie performance snapshots for intraday & historical analysis
    if (snapshotsCreatedCount > 0) {
      await generateMoviePerformanceSnapshots(collectionRunDbId);
    }

    // 4k. Print diagnostic log/report for pricing resolution across movies
    try {
      await logCollectionPricingAuditReport(collectionRunDbId);
    } catch (auditErr) {
      console.error("Failed to output collection pricing audit report:", auditErr);
    }

    // 5. Finalize collection_runs record in PostgreSQL
    const hasAttemptedSessions = (runMeta.sessions_attempted || 0) > 0;
    let finalRunStatus = "SUCCESS";
    if (snapshotsCreatedCount === 0 && hasAttemptedSessions) {
      finalRunStatus = "FAILED";
    } else if (snapshotsCreatedCount < (runMeta.sessions_attempted || 0) && snapshotsCreatedCount > 0) {
      finalRunStatus = "PARTIAL";
    } else if (runMeta.errors && runMeta.errors.length > 0) {
      finalRunStatus = snapshotsCreatedCount > 0 ? "PARTIAL" : "FAILED";
    }
    await query(
      `UPDATE collection_runs SET
        completed_at = NOW(),
        status = $1,
        movies_found = $2,
        sessions_found = $3,
        sessions_attempted = $4,
        sessions_successful = $5,
        sessions_failed = $6,
        snapshots_created = $7,
        errors = $8,
        detailed_seats_captured = $9
       WHERE id = $10;`,
      [
        finalRunStatus,
        runMeta.movies_found || targetIds.length,
        runMeta.sessions_found || 0,
        runMeta.sessions_attempted || 0,
        snapshotsCreatedCount,
        Math.max(0, (runMeta.sessions_attempted || 0) - snapshotsCreatedCount),
        snapshotsCreatedCount,
        JSON.stringify(runMeta.errors || []),
        prepared.detailedSeatCapture,
        collectionRunDbId,
      ]
    );

    // 6. Cleanup stale format_discovery_health records at the end of each collection run:
    // Deletes rows where last_success_at IS NULL AND last_failure_at < NOW() - INTERVAL '2 days'
    await cleanupStaleFormatDiscoveryHealth();

    const durationMs = Date.now() - startTime;
    console.log(`Collection run ${runId} completed in ${durationMs}ms: ${snapshotsCreatedCount} snapshots created (detailedSeatsCaptured: ${prepared.detailedSeatCapture}).`);

    const result: CollectorJobResult = {
      runId,
      status: finalRunStatus,
      moviesFound: runMeta.movies_found || targetIds.length,
      sessionsAttempted: runMeta.sessions_attempted || 0,
      sessionsSuccessful: snapshotsCreatedCount,
      sessionsFailed: Math.max(0, (runMeta.sessions_attempted || 0) - snapshotsCreatedCount),
      snapshotsCreated: snapshotsCreatedCount,
      errors: runMeta.errors || [],
      durationMs,
      detailedSeatsCaptured: prepared.detailedSeatCapture,
    };

    if (activeProgress) {
      activeProgress.status = finalRunStatus;
      activeProgress.snapshots_created = snapshotsCreatedCount;
      activeProgress.elapsed_seconds = durationMs / 1000;
    }

    return result;
  } catch (err: any) {
    console.error("Collection run failed with error:", err);
    throw err;
  } finally {
    isCollectingGlobal = false;
  }
}

/**
 * Executes the NOS collector python pipeline, parses snapshots,
 * and persists the entire relational model into PostgreSQL atomically.
 * Enforces a strict global concurrency lock so only 1 run executes at a time.
 * Backwards compatible wrapper for synchronous execution.
 */
export async function executeCollectionRun(options: CollectorJobOptions = {}): Promise<CollectorJobResult> {
  const prepared = await prepareCollectionRun(options);
  if (!prepared) {
    const active = getActiveProgress();
    return {
      runId: active.progress?.run_id || "busy-" + Date.now(),
      status: "SKIPPED_BUSY",
      moviesFound: active.progress?.movies_total || 0,
      sessionsAttempted: active.progress?.sessions_attempted || 0,
      sessionsSuccessful: active.progress?.sessions_successful || 0,
      sessionsFailed: active.progress?.sessions_failed || 0,
      snapshotsCreated: active.progress?.snapshots_created || 0,
      errors: ["Collection is already running in background."],
      durationMs: 0,
    };
  }

  if (prepared.targetIds.length === 0) {
    return {
      runId: prepared.runId,
      status: "SUCCESS",
      moviesFound: 0,
      sessionsAttempted: 0,
      sessionsSuccessful: 0,
      sessionsFailed: 0,
      snapshotsCreated: 0,
      errors: ["No tracked movies configured."],
      durationMs: Date.now() - prepared.startTime,
    };
  }

  return executeCollectionRunFromPrepared(prepared, options);
}

export async function generateMoviePerformanceSnapshots(collectionRunDbId: number): Promise<void> {
  try {
    const pairsRes = await query<{ movie_id: number; operational_date: string; snapshot_timestamp: Date }>(
      `SELECT DISTINCT 
        s.movie_id, 
        COALESCE(NULLIF(s.operational_date, ''), TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD')) as operational_date,
        MAX(ss.collected_at) as snapshot_timestamp
       FROM seat_snapshots ss
       JOIN sessions s ON ss.session_id = s.id
       JOIN movies m ON s.movie_id = m.id
       LEFT JOIN movies parent ON m.merged_into_movie_id = parent.id
       WHERE ss.collection_run_id = $1
         AND COALESCE(parent.tracking_enabled, m.tracking_enabled) = true
         AND (
           COALESCE(parent.tracking_end_date::text, m.tracking_end_date::text) IS NULL
           OR COALESCE(parent.tracking_end_date::text, m.tracking_end_date::text) >= COALESCE(NULLIF(s.operational_date, ''), TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD'))
         )
       GROUP BY s.movie_id, COALESCE(NULLIF(s.operational_date, ''), TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD'));`,
      [collectionRunDbId]
    );

    for (const pair of pairsRes.rows) {
      const { movie_id, operational_date, snapshot_timestamp } = pair;
      if (!movie_id || !operational_date) continue;

      const aggRes = await query(
        `WITH session_latest_snaps AS (
          SELECT DISTINCT ON (s.id)
            s.id as session_id,
            s.starts_at,
            s.format,
            ss.sellable_seats,
            ss.available_seats,
            ss.unavailable_seats,
            ss.occupancy_proxy,
            ss.collected_at
          FROM sessions s
          JOIN seat_snapshots ss ON ss.session_id = s.id
          JOIN movies m ON s.movie_id = m.id
          LEFT JOIN movies parent ON m.merged_into_movie_id = parent.id
          WHERE s.movie_id = $1 
            AND COALESCE(parent.tracking_enabled, m.tracking_enabled) = true
            AND (
              COALESCE(parent.tracking_end_date::text, m.tracking_end_date::text) IS NULL
              OR COALESCE(parent.tracking_end_date::text, m.tracking_end_date::text) >= $2::text
            )
            AND (s.operational_date = $2::text OR TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD') = $2::text)
            AND ss.collected_at <= $3
          ORDER BY s.id, ss.collected_at DESC
        ),
        session_transitions AS (
          SELECT DISTINCT ON (st.session_id)
            st.session_id,
            st.newly_unavailable,
            st.newly_available,
            st.sales_velocity_proxy
          FROM seat_transitions st
          WHERE st.session_id IN (SELECT session_id FROM session_latest_snaps)
            AND st.transition_timestamp <= $3
          ORDER BY st.session_id, st.transition_timestamp DESC
        ),
        ${getSessionPricesSqlCte()}
        SELECT 
          COUNT(sls.session_id) as showcount_total,
          COUNT(CASE WHEN sls.starts_at <= $3 THEN 1 END) as shows_started,
          COUNT(CASE WHEN sls.starts_at + INTERVAL '2 hours' <= $3 THEN 1 END) as shows_completed,
          COUNT(CASE WHEN sls.starts_at + INTERVAL '2 hours' > $3 THEN 1 END) as shows_remaining,
          COALESCE(SUM(sls.sellable_seats), 0) as sellable_capacity,
          COALESCE(SUM(sls.available_seats), 0) as available_seats,
          COALESCE(SUM(GREATEST(0, sls.unavailable_seats - sp.structural_blocked_seats)), 0) as unavailable_seats,
          COALESCE(SUM(st.newly_unavailable), 0) as newly_unavailable,
          COALESCE(SUM(st.newly_available), 0) as newly_available,
          COALESCE(SUM(st.sales_velocity_proxy), 0.0) as sales_velocity,
          ROUND(AVG(sp.resolved_unit_price_raw)::numeric, 2) as avg_raw_price,
          ROUND(AVG(sp.gamma)::numeric, 3) as avg_gamma,
          ROUND(AVG(sp.resolved_unit_price)::numeric, 2) as avg_resolved_price,
          COALESCE(SUM(GREATEST(0, sls.unavailable_seats - sp.structural_blocked_seats) * sp.resolved_unit_price), 0.0) as estimated_revenue
        FROM session_latest_snaps sls
        LEFT JOIN session_transitions st ON sls.session_id = st.session_id
        LEFT JOIN session_prices sp ON sls.session_id = sp.session_id;`,
        [movie_id, operational_date, snapshot_timestamp]
      );

      if (aggRes.rows.length > 0) {
        const row = aggRes.rows[0];
        const showcountTotal = parseInt(row.showcount_total, 10) || 0;
        const showsStarted = parseInt(row.shows_started, 10) || 0;
        const showsCompleted = parseInt(row.shows_completed, 10) || 0;
        const showsRemaining = parseInt(row.shows_remaining, 10) || 0;
        const sellableCapacity = parseInt(row.sellable_capacity, 10) || 0;
        const availableSeats = parseInt(row.available_seats, 10) || 0;
        const unavailableSeats = parseInt(row.unavailable_seats, 10) || 0;
        const newlyUnavailable = parseInt(row.newly_unavailable, 10) || 0;
        const newlyAvailable = parseInt(row.newly_available, 10) || 0;
        const salesVelocity = parseFloat(row.sales_velocity) || 0.0;
        const estimatedRevenue = Math.round((parseFloat(row.estimated_revenue) || 0.0) * 100) / 100;
        const estimatedAdmissions = unavailableSeats;
        const occupancyProxy = sellableCapacity > 0 ? unavailableSeats / sellableCapacity : 0.0;
        const revenuePerShow = showcountTotal > 0 ? Math.round((estimatedRevenue / showcountTotal) * 100) / 100 : 0.0;
        const admissionsPerShow = showcountTotal > 0 ? Math.round((estimatedAdmissions / showcountTotal) * 10) / 10 : 0.0;
        const avgRawPrice = row.avg_raw_price !== null ? parseFloat(row.avg_raw_price) : null;
        const avgGamma = row.avg_gamma !== null ? parseFloat(row.avg_gamma) : 1.0;
        const avgResolvedPrice = row.avg_resolved_price !== null ? parseFloat(row.avg_resolved_price) : null;

        await query(
          `INSERT INTO movie_performance_snapshots (
            movie_id, operational_date, snapshot_timestamp, collection_run_id,
            showcount_total, shows_started, shows_completed, shows_remaining,
            sellable_capacity, available_seats, unavailable_seats, occupancy_proxy,
            estimated_admissions, estimated_revenue, revenue_per_show, admissions_per_show,
            newly_unavailable, newly_available, sales_velocity,
            resolved_unit_price_raw, resolved_unit_price, gamma
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22);`,
          [
            movie_id,
            operational_date,
            snapshot_timestamp,
            collectionRunDbId,
            showcountTotal,
            showsStarted,
            showsCompleted,
            showsRemaining,
            sellableCapacity,
            availableSeats,
            unavailableSeats,
            occupancyProxy,
            estimatedAdmissions,
            estimatedRevenue,
            revenuePerShow,
            admissionsPerShow,
            newlyUnavailable,
            newlyAvailable,
            salesVelocity,
            avgRawPrice,
            avgResolvedPrice,
            avgGamma,
          ]
        );
      }
    }
  } catch (err) {
    console.error("Failed to generate movie performance snapshots:", err);
  }
}
