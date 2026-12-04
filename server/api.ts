import { Router } from "express";
import { spawn } from "child_process";
import { 
  getMovieDailyBreakdown, 
  getWeekendBoxOffice, 
  getWeeklyBoxOffice 
} from "./boxoffice";
import { getMoviePresaleCurve } from "./presale";
import { query } from "./db";
import { scheduler } from "./scheduler";
import { 
  executeCollectionRun, 
  getActiveProgress, 
  prepareCollectionRun, 
  executeCollectionRunFromPrepared,
  resetFormatDiscoveryFailuresForMovie
} from "./collector";
import { 
  resolveSessionUnitPriceJs, 
  recalculateAllPerformanceSnapshots,
  getMovieResolvedPricesForCalibration,
  syncCalibrationFactorsToDb,
  computeRoomStructuralBlocks,
  getSessionPricesSqlCte,
  cleanMovieTitle,
  mergeDuplicateMoviesInDb
} from "./revenue";
import { computeMovieEODForecast, runHistoricalBacktests, getBacktestSummaryMetrics } from "./forecast";
import { runDiagnostics } from "./diagnostics";
import { executeRetentionPurge, getGranularTablesBloat } from "./retention";
import { getCached, setCached, shouldBypassCache } from "./cache";

export const apiRouter = Router();

// Health check
apiRouter.get("/health", async (req, res) => {
  try {
    const dbRes = await query("SELECT NOW() as now;");
    res.json({
      status: "ok",
      database: "connected",
      dbTime: dbRes.rows[0].now,
      scheduler: scheduler.getStatus(),
    });
  } catch (err: any) {
    res.status(500).json({ status: "error", database: "disconnected", error: err.message });
  }
});

// Browse full NOS movies catalog with DB tracking status
apiRouter.get("/movies/catalog", async (req, res) => {
  try {
    // 1. Fetch live catalog from NOS via python job
    const rawCatalogJson = await new Promise<string>((resolve, reject) => {
      const py = spawn("python3", ["nos_collector_job.py", "--browse-all-movies"], { cwd: process.cwd() });
      let stdout = "";
      let stderr = "";
      py.stdout.on("data", (d) => (stdout += d.toString()));
      py.stderr.on("data", (d) => (stderr += d.toString()));
      py.on("close", (code) => {
        if (code !== 0 && !stdout.trim()) {
          reject(new Error(`Python scraper exited with code ${code}: ${stderr}`));
        } else {
          resolve(stdout);
        }
      });
    });

    const parsed = JSON.parse(rawCatalogJson);
    const rawLiveMovies: any[] = parsed.movies || [];

    // Group and deduplicate raw live movies by cleaned title (merging VO and VP catalog entries)
    const liveMap = new Map<string, any>();
    for (const m of rawLiveMovies) {
      if (!m.title && !m.external_id) continue;
      const cleanTitle = cleanMovieTitle(m.title) || m.title;
      const key = cleanTitle.toLowerCase();
      const extId = String(m.external_id || key).trim();

      if (!liveMap.has(key)) {
        liveMap.set(key, {
          ...m,
          title: cleanTitle,
          external_id: extId,
          formats: Array.from(new Set(m.formats || [])),
        });
      } else {
        const existing = liveMap.get(key);
        const mergedFormats = Array.from(new Set([...(existing.formats || []), ...(m.formats || [])]));
        liveMap.set(key, {
          ...existing,
          poster_url: existing.poster_url || m.poster_url || "",
          duration: existing.duration || m.duration,
          age_rating: existing.age_rating || m.age_rating,
          release_date: existing.release_date || m.release_date,
          status: existing.status === "CURRENTLY_PLAYING" || m.status === "CURRENTLY_PLAYING" ? "CURRENTLY_PLAYING" : existing.status,
          is_currently_playing: Boolean(existing.is_currently_playing || m.is_currently_playing),
          formats: mergedFormats,
        });
      }
    }
    const liveMovies = Array.from(liveMap.values());

    // 2. Safely batch-sync all raw catalog versions into DB via a single bulk unnest() query (1 round-trip)
    const validRaw = rawLiveMovies.filter((m) => Boolean(m.external_id));
    if (validRaw.length > 0) {
      // Deduplicate by external_id to ensure ON CONFLICT DO UPDATE operates safely
      const uniqueByExtId = new Map<string, any>();
      for (const m of validRaw) {
        uniqueByExtId.set(String(m.external_id), m);
      }
      const uniqueList = Array.from(uniqueByExtId.values());

      const extIds: string[] = [];
      const titles: string[] = [];
      const posterUrls: string[] = [];
      const durations: (number | null)[] = [];
      const ageRatings: string[] = [];
      const releaseDates: string[] = [];

      for (const m of uniqueList) {
        extIds.push(String(m.external_id));
        titles.push(cleanMovieTitle(m.title) || m.title || "Unknown Movie");
        posterUrls.push(m.poster_url || "");
        durations.push(m.duration ? Number(m.duration) : null);
        ageRatings.push(m.age_rating || "");
        releaseDates.push(m.release_date || "");
      }

      await query(
        `INSERT INTO movies (external_id, title, poster_url, duration, age_rating, release_date, tracking_enabled, updated_at)
         SELECT 
           u.external_id,
           u.title,
           u.poster_url,
           u.duration,
           u.age_rating,
           u.release_date,
           FALSE,
           NOW()
         FROM unnest(
           $1::text[],
           $2::text[],
           $3::text[],
           $4::int[],
           $5::text[],
           $6::text[]
         ) AS u(external_id, title, poster_url, duration, age_rating, release_date)
         ON CONFLICT (external_id) DO UPDATE SET
           title = COALESCE(NULLIF(NULLIF(EXCLUDED.title, 'Unknown Movie'), ''), movies.title),
           poster_url = COALESCE(NULLIF(EXCLUDED.poster_url, ''), movies.poster_url),
           duration = COALESCE(EXCLUDED.duration, movies.duration),
           age_rating = COALESCE(NULLIF(EXCLUDED.age_rating, ''), movies.age_rating),
           release_date = COALESCE(NULLIF(EXCLUDED.release_date, ''), movies.release_date),
           updated_at = NOW();`,
        [extIds, titles, posterUrls, durations, ageRatings, releaseDates]
      );
    }

    // Trigger background movie deduplication without awaiting (throttled to 5m, non-blocking)
    const forceResync = req.query.force_resync === "true" || req.query.force === "true";
    mergeDuplicateMoviesInDb({ force: forceResync }).catch((err) => {
      console.error("Background movie deduplication error:", err);
    });

    // 3. Fetch local tracking states for canonical and linked records
    const dbMovies = await query(`
      SELECT 
        m.id, 
        m.external_id, 
        COALESCE(parent.title, m.title) AS title, 
        m.poster_url, 
        m.duration, 
        m.age_rating, 
        m.release_date, 
        COALESCE(parent.tracking_enabled, m.tracking_enabled, false) AS tracking_enabled, 
        COALESCE(parent.tracking_end_date, m.tracking_end_date) AS tracking_end_date, 
        COALESCE(parent.last_schedule_discovery_success_at, m.last_schedule_discovery_success_at) AS last_schedule_discovery_success_at, 
        m.updated_at 
      FROM movies m
      LEFT JOIN movies parent ON m.merged_into_movie_id = parent.id;
    `);
    const trackingMap = new Map<string, any>();
    for (const m of dbMovies.rows) {
      if (m.external_id) trackingMap.set(m.external_id, m);
      if (m.title) trackingMap.set(m.title.toLowerCase(), m);
    }

    const merged = liveMovies.map((m) => {
      const dbEntry = trackingMap.get(m.external_id) || trackingMap.get(m.title.toLowerCase());
      return {
        ...m,
        id: dbEntry ? dbEntry.id : null,
        title: dbEntry ? dbEntry.title : m.title,
        tracking_enabled: dbEntry ? dbEntry.tracking_enabled : false,
        tracking_end_date: dbEntry ? (dbEntry.tracking_end_date ? String(dbEntry.tracking_end_date).slice(0, 10) : null) : null,
        last_schedule_discovery_success_at: dbEntry?.last_schedule_discovery_success_at || null,
      };
    });

    res.json({ movies: merged });
  } catch (err: any) {
    console.error("Error fetching movies catalog:", err);
    res.status(500).json({ error: err.message });
  }
});

// Toggle tracking or update tracking end date for a movie
apiRouter.post("/movies/track", async (req, res) => {
  try {
    const { id, external_id, title, poster_url, duration, age_rating, release_date, tracking_enabled, tracking_end_date } = req.body;
    if (!external_id && !id && !title) {
      return res.status(400).json({ error: "external_id, id, or title is required" });
    }

    const isTracking = Boolean(tracking_enabled);
    const cleanTitle = (cleanMovieTitle(title) || title || "").trim();

    let targetEndDate: string | null | undefined = undefined;
    if (tracking_end_date !== undefined) {
      const rawVal = tracking_end_date;
      if (rawVal === null || rawVal === "" || rawVal === "null" || rawVal === "undefined") {
        targetEndDate = null;
      } else if (typeof rawVal === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawVal.trim())) {
        targetEndDate = rawVal.trim();
      } else {
        targetEndDate = null;
      }
    }

    // Look up existing movie from DB to prevent overwriting known title with fallback
    let existingDbMovie: any = null;
    if (id) {
      const res = await query(`SELECT * FROM movies WHERE id = $1 LIMIT 1;`, [id]);
      existingDbMovie = res.rows[0];
    } else if (external_id) {
      const res = await query(`SELECT * FROM movies WHERE external_id = $1 LIMIT 1;`, [external_id]);
      existingDbMovie = res.rows[0];
    } else if (cleanTitle) {
      const res = await query(`SELECT * FROM movies WHERE LOWER(title) = LOWER($1) LIMIT 1;`, [cleanTitle]);
      existingDbMovie = res.rows[0];
    }

    const currentOpDate = getOperationalDateStr();
    const wasTracking = existingDbMovie ? Boolean(existingDbMovie.tracking_enabled) : false;
    const wasExpired = Boolean(existingDbMovie?.tracking_end_date && existingDbMovie.tracking_end_date < currentOpDate);

    const resolvedTitle = (cleanTitle && cleanTitle !== "Unknown Movie")
      ? cleanTitle
      : (existingDbMovie?.title && existingDbMovie.title !== "Unknown Movie"
          ? existingDbMovie.title
          : (cleanTitle || "Untitled Movie"));

    if (id) {
      if (targetEndDate !== undefined) {
        await query(
          `UPDATE movies 
           SET tracking_enabled = $1, 
               tracking_end_date = $2, 
               title = COALESCE(NULLIF(NULLIF($3, 'Unknown Movie'), ''), title), 
               updated_at = NOW() 
           WHERE id = $4;`,
          [isTracking, targetEndDate, resolvedTitle, id]
        );
      } else {
        await query(
          `UPDATE movies 
           SET tracking_enabled = $1, 
               title = COALESCE(NULLIF(NULLIF($2, 'Unknown Movie'), ''), title), 
               updated_at = NOW() 
           WHERE id = $3;`,
          [isTracking, resolvedTitle, id]
        );
      }
    } else if (external_id) {
      if (targetEndDate !== undefined) {
        await query(
          `INSERT INTO movies (external_id, title, poster_url, duration, age_rating, release_date, tracking_enabled, tracking_end_date, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
           ON CONFLICT (external_id) DO UPDATE SET
             tracking_enabled = EXCLUDED.tracking_enabled,
             tracking_end_date = EXCLUDED.tracking_end_date,
             title = COALESCE(NULLIF(NULLIF(EXCLUDED.title, 'Unknown Movie'), ''), movies.title),
             poster_url = COALESCE(NULLIF(EXCLUDED.poster_url, ''), movies.poster_url),
             updated_at = NOW();`,
          [external_id, resolvedTitle, poster_url || existingDbMovie?.poster_url || "", duration || existingDbMovie?.duration || null, age_rating || existingDbMovie?.age_rating || "", release_date || existingDbMovie?.release_date || "", isTracking, targetEndDate]
        );
      } else {
        await query(
          `INSERT INTO movies (external_id, title, poster_url, duration, age_rating, release_date, tracking_enabled, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
           ON CONFLICT (external_id) DO UPDATE SET
             tracking_enabled = EXCLUDED.tracking_enabled,
             title = COALESCE(NULLIF(NULLIF(EXCLUDED.title, 'Unknown Movie'), ''), movies.title),
             poster_url = COALESCE(NULLIF(EXCLUDED.poster_url, ''), movies.poster_url),
             updated_at = NOW();`,
          [external_id, resolvedTitle, poster_url || existingDbMovie?.poster_url || "", duration || existingDbMovie?.duration || null, age_rating || existingDbMovie?.age_rating || "", release_date || existingDbMovie?.release_date || "", isTracking]
        );
      }
    }

    if (cleanTitle && cleanTitle !== "Unknown Movie") {
      if (targetEndDate !== undefined) {
        await query(
          `UPDATE movies SET tracking_enabled = $1, tracking_end_date = $2, title = $3 WHERE LOWER(title) = LOWER($3);`,
          [isTracking, targetEndDate, cleanTitle]
        );
      } else {
        await query(
          `UPDATE movies SET tracking_enabled = $1, title = $2 WHERE LOWER(title) = LOWER($2);`,
          [isTracking, cleanTitle]
        );
      }
    }

    // Trigger background merge check (throttled to 5m, non-blocking)
    mergeDuplicateMoviesInDb().catch((err) => {
      console.error("Background movie deduplication error:", err);
    });

    let movieRes;
    if (id) {
      movieRes = await query(`SELECT * FROM movies WHERE id = $1;`, [id]);
    } else if (external_id) {
      movieRes = await query(`SELECT * FROM movies WHERE external_id = $1 LIMIT 1;`, [external_id]);
    } else if (cleanTitle && cleanTitle !== "Unknown Movie") {
      movieRes = await query(`SELECT * FROM movies WHERE LOWER(title) = LOWER($1) LIMIT 1;`, [cleanTitle]);
    }

    const movie = movieRes.rows[0];

    // Reset consecutive_failures to 0 for its formats if tracking_enabled flipped from false back to true
    // or if an expired tracking window was re-opened (so old failures don't immediately re-trigger alerts)
    const isNowActive = isTracking && (!movie?.tracking_end_date || movie.tracking_end_date >= currentOpDate);
    if (movie && ((!wasTracking && isTracking) || (wasExpired && isNowActive))) {
      await resetFormatDiscoveryFailuresForMovie(movie.id, movie.title || resolvedTitle);
    }

    // If enabled and still effectively active, trigger a background collection sweep for this movie and all its merged versions
    if (isTracking && movie) {
      const isStillActive = !movie.tracking_end_date || movie.tracking_end_date >= currentOpDate;
      if (isStillActive) {
        const extIdsRes = await query<{ external_id: string }>(
          `SELECT external_id FROM movies WHERE (id = $1 OR merged_into_movie_id = $1) AND external_id IS NOT NULL;`,
          [movie.id]
        );
        const movieExtIds = extIdsRes.rows.map((r) => r.external_id).filter(Boolean);
        executeCollectionRun({ movieExternalIds: movieExtIds.length > 0 ? movieExtIds : [movie.external_id] }).catch((e) =>
          console.error("Background initial collection failed:", e)
        );
      }
    }

    res.json({ success: true, movie });
  } catch (err: any) {
    console.error("Error updating tracking status:", err);
    res.status(500).json({ error: err.message });
  }
});

// Manual "merge into existing movie" action as permanent fallback for release variants
apiRouter.post("/movies/:id/merge-into", async (req, res) => {
  try {
    const sourceParam = req.params.id;
    const { target_movie_id, target_id } = req.body || {};
    const targetParam = target_movie_id || target_id;

    if (!sourceParam) {
      return res.status(400).json({ error: "Source movie id is required in URL parameter" });
    }
    if (!targetParam) {
      return res.status(400).json({ error: "target_movie_id is required in request body" });
    }

    // 1. Resolve source movie by numeric id or external_id
    const isSourceNumeric = /^\d+$/.test(String(sourceParam).trim());
    const sourceQuery = isSourceNumeric
      ? "SELECT id, external_id, title, tracking_enabled, tracking_end_date, merged_into_movie_id FROM movies WHERE id = $1 LIMIT 1;"
      : "SELECT id, external_id, title, tracking_enabled, tracking_end_date, merged_into_movie_id FROM movies WHERE external_id = $1 LIMIT 1;";
    const sourceRes = await query<{
      id: number;
      external_id: string;
      title: string;
      tracking_enabled: boolean;
      tracking_end_date: string | null;
      merged_into_movie_id: number | null;
    }>(sourceQuery, [isSourceNumeric ? Number(sourceParam) : String(sourceParam).trim()]);

    if (sourceRes.rows.length === 0) {
      return res.status(404).json({ error: `Source movie not found for identifier: ${sourceParam}` });
    }
    const sourceMovie = sourceRes.rows[0];

    // 2. Resolve target movie by numeric id or external_id
    const isTargetNumeric = /^\d+$/.test(String(targetParam).trim());
    const targetQuery = isTargetNumeric
      ? "SELECT id, external_id, title, tracking_enabled, tracking_end_date, merged_into_movie_id FROM movies WHERE id = $1 LIMIT 1;"
      : "SELECT id, external_id, title, tracking_enabled, tracking_end_date, merged_into_movie_id FROM movies WHERE external_id = $1 LIMIT 1;";
    const targetRes = await query<{
      id: number;
      external_id: string;
      title: string;
      tracking_enabled: boolean;
      tracking_end_date: string | null;
      merged_into_movie_id: number | null;
    }>(targetQuery, [isTargetNumeric ? Number(targetParam) : String(targetParam).trim()]);

    if (targetRes.rows.length === 0) {
      return res.status(404).json({ error: `Target movie not found for identifier: ${targetParam}` });
    }
    const targetMovie = targetRes.rows[0];

    // Check self-merge
    if (sourceMovie.id === targetMovie.id) {
      return res.status(400).json({ error: "Cannot merge a movie into itself" });
    }

    // Resolve canonical target ID (if target was already merged into another movie)
    const canonicalTargetId = targetMovie.merged_into_movie_id || targetMovie.id;
    if (canonicalTargetId === sourceMovie.id) {
      return res.status(400).json({ error: "Circular merge detected" });
    }

    // Fetch canonical target details
    const canonicalRes = await query<{
      id: number;
      external_id: string;
      title: string;
      tracking_enabled: boolean;
      tracking_end_date: string | null;
    }>("SELECT id, external_id, title, tracking_enabled, tracking_end_date FROM movies WHERE id = $1;", [canonicalTargetId]);
    const canonicalMovie = canonicalRes.rows[0] || targetMovie;

    console.log(`[Manual Merge] Merging source movie "${sourceMovie.title}" (ID: ${sourceMovie.id}) into canonical movie "${canonicalMovie.title}" (ID: ${canonicalTargetId})`);

    // 3. Keep tracking_enabled as-is on the source row (or enable if canonical is enabled so scraper visits both catalog entries),
    // and set merged_into_movie_id to canonicalTargetId
    const shouldSourceTrack = sourceMovie.tracking_enabled || canonicalMovie.tracking_enabled;
    const shouldCanonicalTrack = canonicalMovie.tracking_enabled || sourceMovie.tracking_enabled;

    // Propagate tracking to canonical if source was tracked
    if (shouldCanonicalTrack !== canonicalMovie.tracking_enabled) {
      await query("UPDATE movies SET tracking_enabled = $1, updated_at = NOW() WHERE id = $2;", [shouldCanonicalTrack, canonicalTargetId]);
      if (!canonicalMovie.tracking_enabled && shouldCanonicalTrack) {
        await resetFormatDiscoveryFailuresForMovie(canonicalTargetId, canonicalMovie.title);
      }
    }

    // Update source row: set merged_into_movie_id = canonicalTargetId, keep tracking_enabled active
    await query(
      `UPDATE movies 
       SET merged_into_movie_id = $1,
           tracking_enabled = $2,
           updated_at = NOW()
       WHERE id = $3;`,
      [canonicalTargetId, shouldSourceTrack, sourceMovie.id]
    );

    // If any other movie was pointing to sourceMovie.id, redirect to canonicalTargetId
    await query("UPDATE movies SET merged_into_movie_id = $1, updated_at = NOW() WHERE merged_into_movie_id = $2;", [canonicalTargetId, sourceMovie.id]);

    // 4. Re-link existing database sessions, snapshots, backtests, and calibration factors
    await query("UPDATE sessions SET movie_id = $1 WHERE movie_id = $2;", [canonicalTargetId, sourceMovie.id]);
    await query("UPDATE movie_performance_snapshots SET movie_id = $1 WHERE movie_id = $2;", [canonicalTargetId, sourceMovie.id]);
    await query("UPDATE forecast_backtests SET movie_id = $1 WHERE movie_id = $2;", [canonicalTargetId, sourceMovie.id]);
    await query(
      `UPDATE calibration_factors SET movie_id = $1 WHERE movie_id = $2 
       AND NOT EXISTS (SELECT 1 FROM calibration_factors WHERE movie_id = $1);`,
      [canonicalTargetId, sourceMovie.id]
    );
    await query("DELETE FROM calibration_factors WHERE movie_id = $1;", [sourceMovie.id]);

    // 5. Recalculate performance snapshots for the merged movie
    await recalculateAllPerformanceSnapshots(canonicalTargetId);

    // 6. Trigger collection sweep for both external IDs if tracking is enabled
    if (shouldCanonicalTrack) {
      const extIdsRes = await query<{ external_id: string }>(
        `SELECT external_id FROM movies WHERE (id = $1 OR merged_into_movie_id = $1) AND external_id IS NOT NULL;`,
        [canonicalTargetId]
      );
      const movieExtIds = extIdsRes.rows.map((r) => r.external_id).filter(Boolean);
      if (movieExtIds.length > 0) {
        executeCollectionRun({ movieExternalIds: movieExtIds }).catch((e) =>
          console.error("[Manual Merge] Background collection trigger failed:", e)
        );
      }
      // Trigger background merge check to ensure all variant links and titles stay unified
      mergeDuplicateMoviesInDb({ force: true }).catch((e) =>
        console.error("[Manual Merge] Background deduplication trigger failed:", e)
      );
    }

    res.json({
      success: true,
      source_movie_id: sourceMovie.id,
      canonical_movie_id: canonicalTargetId,
      canonical_movie_title: canonicalMovie.title,
      message: `Successfully linked and merged "${sourceMovie.title}" into canonical "${canonicalMovie.title}". Future scraper runs will persist sessions under ID ${canonicalTargetId}.`
    });
  } catch (err: any) {
    console.error("[Manual Merge] Error merging movie:", err);
    res.status(500).json({ error: err.message || "Failed to merge movie" });
  }
});

// POST /api/movies/resync - Manual endpoint to trigger deduplication scan immediately (bypassing throttle)
apiRouter.post("/movies/resync", async (req, res) => {
  try {
    const force = req.body?.force !== undefined ? Boolean(req.body.force) : true;
    console.log(`[API] Manual movie catalog resync triggered (force=${force})`);
    const mergedCount = await mergeDuplicateMoviesInDb({ force });
    res.json({
      success: true,
      merged_count: mergedCount,
      message: force ? "Forced movie catalog deduplication completed" : "Movie catalog deduplication completed",
    });
  } catch (err: any) {
    console.error("[API] Error resyncing movie duplicates:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Summary dashboard metrics for all tracked movies (Based on CURRENT/FUTURE sessions only)
// Optimized: Single query with CTEs instead of N+1 per movie
apiRouter.get("/dashboard/summary", async (req, res) => {
  try {
    const cacheKey = "dashboard:summary";
    if (!shouldBypassCache(req)) {
      const cached = getCached<{ tracked_movies: any[]; total_tracked_movies: number }>(cacheKey);
      if (cached) {
        return res.json({ ...cached, scheduler: scheduler.getStatus() });
      }
    }

    // Single consolidated query using CTEs
    const summaryRes = await query(`
      WITH active_movies AS (
        SELECT id, external_id, title, poster_url, duration, age_rating, release_date,
               tracking_enabled, tracking_end_date, last_schedule_discovery_success_at
        FROM movies
        WHERE tracking_enabled = true
          AND merged_into_movie_id IS NULL
          AND (tracking_end_date IS NULL OR tracking_end_date >= TO_CHAR((NOW() AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD')::date)
      ),
      current_sessions AS (
        SELECT s.id as session_id, s.movie_id, s.cinema_id, s.format, s.operational_date,
               r.external_id as room_external_id
        FROM sessions s
        LEFT JOIN rooms r ON s.room_id = r.id
        WHERE s.active = true
          AND (s.starts_at IS NULL OR s.starts_at >= NOW() - INTERVAL '30 minutes')
          AND s.movie_id IN (SELECT id FROM active_movies)
      ),
      latest_snapshots AS (
        SELECT DISTINCT ON (cs.session_id)
          cs.session_id,
          cs.movie_id,
          cs.cinema_id,
          cs.format,
          cs.operational_date,
          cs.room_external_id,
          ss.id as snapshot_id,
          ss.collected_at,
          ss.total_seats,
          ss.sellable_seats,
          ss.available_seats,
          ss.unavailable_seats,
          ss.safety_seats,
          ss.unknown_seats,
          ss.occupancy_proxy,
          ss.invariant_valid,
          COALESCE(sb.blocked_count, 0)::int as structural_blocked_seats
        FROM current_sessions cs
        JOIN seat_snapshots ss ON ss.session_id = cs.session_id
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int as blocked_count
          FROM room_structural_blocks rsb
          WHERE rsb.theater_room_uuid = cs.room_external_id
            AND rsb.first_observed_at::date <= NULLIF(cs.operational_date, '')::date
            AND (rsb.removed_at IS NULL OR rsb.removed_at::date > NULLIF(cs.operational_date, '')::date)
        ) sb ON true
        ORDER BY cs.session_id, ss.collected_at DESC
      ),
      latest_transitions AS (
        SELECT DISTINCT ON (session_id)
          session_id,
          newly_unavailable,
          newly_available,
          sales_velocity_proxy
        FROM seat_transitions
        WHERE session_id IN (SELECT session_id FROM latest_snapshots)
        ORDER BY session_id, transition_timestamp DESC
      ),
      session_prices AS (
        SELECT session_id, ticket_type, price, is_default, seats_count
        FROM session_ticket_prices
        WHERE session_id IN (SELECT session_id FROM latest_snapshots)
          AND price > 0
      )
      SELECT
        am.id as movie_id,
        am.external_id,
        am.title,
        am.poster_url,
        am.duration,
        am.age_rating,
        am.release_date,
        am.tracking_enabled,
        am.tracking_end_date,
        am.last_schedule_discovery_success_at,
        COUNT(DISTINCT ls.session_id) as sessions_count,
        COUNT(DISTINCT ls.cinema_id) as cinemas_count,
        COALESCE(SUM(ls.sellable_seats), 0) as total_sellable_capacity,
        COALESCE(SUM(ls.available_seats), 0) as total_available_seats,
        COALESCE(SUM(GREATEST(0, ls.unavailable_seats - ls.structural_blocked_seats)), 0) as total_unavailable_seats,
        COALESCE(SUM(ls.safety_seats), 0) as total_safety_seats,
        MAX(ls.collected_at) as latest_collection_time,
        COALESCE(SUM(lt.newly_unavailable), 0) as newly_unavailable_delta,
        COALESCE(SUM(lt.newly_available), 0) as newly_available_delta,
        COALESCE(SUM(lt.sales_velocity_proxy), 0) as total_velocity
      FROM active_movies am
      LEFT JOIN latest_snapshots ls ON ls.movie_id = am.id
      LEFT JOIN latest_transitions lt ON lt.session_id = ls.session_id
      GROUP BY am.id, am.external_id, am.title, am.poster_url, am.duration, am.age_rating, am.release_date,
               am.tracking_enabled, am.tracking_end_date, am.last_schedule_discovery_success_at
      ORDER BY am.title ASC;
    `);

    // Fetch prices for revenue calculation (single query for all sessions)
    const sessionIds = summaryRes.rows
      .flatMap(r => r.sessions_count > 0 ? [] : []) // placeholder, we need actual session IDs
      // Actually we need session IDs from latest_snapshots - let's get them in a separate query
      ;

    // Get all session IDs for price lookup
    const sessionIdsRes = await query(`
      SELECT DISTINCT ON (s.id) s.id as session_id, s.movie_id
      FROM sessions s
      JOIN seat_snapshots ss ON ss.session_id = s.id
      WHERE s.active = true
        AND (s.starts_at IS NULL OR s.starts_at >= NOW() - INTERVAL '30 minutes')
        AND s.movie_id IN (SELECT id FROM movies WHERE tracking_enabled = true AND merged_into_movie_id IS NULL
                           AND (tracking_end_date IS NULL OR tracking_end_date >= TO_CHAR((NOW() AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD')::date))
      ORDER BY s.id, ss.collected_at DESC
    `);
    const allSessionIds = sessionIdsRes.rows.map(r => r.session_id);
    const sessionToMovie = new Map(sessionIdsRes.rows.map(r => [r.session_id, r.movie_id]));

    const pricesRes = allSessionIds.length > 0 ? await query(
      `SELECT session_id, ticket_type, price, is_default, seats_count FROM session_ticket_prices
       WHERE session_id = ANY($1::int[]) AND price > 0;`,
      [allSessionIds]
    ) : { rows: [] };

    const pricesBySession = new Map<number, any[]>();
    for (const p of pricesRes.rows) {
      if (!pricesBySession.has(p.session_id)) pricesBySession.set(p.session_id, []);
      pricesBySession.get(p.session_id)!.push(p);
    }

    // Compute revenue per movie
    const revenueByMovie = new Map<number, number>();
    if (allSessionIds.length > 0) {
      const snapsForRevenue = await query(`
        SELECT DISTINCT ON (s.id) s.id as session_id, s.movie_id, s.format, ss.unavailable_seats,
               COALESCE(sb.blocked_count, 0)::int as structural_blocked_seats
        FROM sessions s
        JOIN seat_snapshots ss ON ss.session_id = s.id
        LEFT JOIN rooms r ON s.room_id = r.id
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int as blocked_count
          FROM room_structural_blocks rsb
          WHERE rsb.theater_room_uuid = r.external_id
            AND rsb.first_observed_at::date <= NULLIF(s.operational_date, '')::date
            AND (rsb.removed_at IS NULL OR rsb.removed_at::date > NULLIF(s.operational_date, '')::date)
        ) sb ON true
        WHERE s.active = true
          AND (s.starts_at IS NULL OR s.starts_at >= NOW() - INTERVAL '30 minutes')
          AND s.id = ANY($1::int[])
        ORDER BY s.id, ss.collected_at DESC
      `, [allSessionIds]);

      for (const snap of snapsForRevenue.rows) {
        const sPrices = pricesBySession.get(snap.session_id) || [];
        const avgTicket = resolveSessionUnitPriceJs(snap.format, sPrices);
        const blocked = Number(snap.structural_blocked_seats || 0);
        const effectiveUnavail = Math.max(0, Number(snap.unavailable_seats) - blocked);
        const rev = effectiveUnavail * avgTicket;
        revenueByMovie.set(snap.movie_id, (revenueByMovie.get(snap.movie_id) || 0) + rev);
      }
    }

    const summaryList = summaryRes.rows.map((row) => {
      const movieId = Number(row.movie_id);
      const totalSellable = Number(row.total_sellable_capacity);
      const totalUnavailable = Number(row.total_unavailable_seats);
      return {
        id: movieId,
        external_id: row.external_id,
        title: row.title,
        poster_url: row.poster_url,
        duration: row.duration,
        age_rating: row.age_rating,
        release_date: row.release_date,
        tracking_enabled: row.tracking_enabled,
        tracking_end_date: row.tracking_end_date ? String(row.tracking_end_date).slice(0, 10) : null,
        sessions_count: Number(row.sessions_count),
        cinemas_count: Number(row.cinemas_count),
        total_sellable_capacity: totalSellable,
        available_seats: Number(row.total_available_seats),
        unavailable_seats: totalUnavailable,
        safety_seats: Number(row.total_safety_seats),
        occupancy_proxy: totalSellable > 0 ? totalUnavailable / totalSellable : 0,
        newly_unavailable: Number(row.newly_unavailable_delta),
        newly_available: Number(row.newly_available_delta),
        sales_velocity_proxy: Number(row.total_velocity),
        estimated_revenue: Math.round((revenueByMovie.get(movieId) || 0) * 100) / 100,
        latest_collection_time: row.latest_collection_time ? new Date(row.latest_collection_time).toISOString() : null,
        last_schedule_discovery_success_at: row.last_schedule_discovery_success_at
          ? new Date(row.last_schedule_discovery_success_at).toISOString()
          : null,
      };
    });

    const payload = setCached(cacheKey, {
      tracked_movies: summaryList,
      total_tracked_movies: summaryList.length,
    }, 30000);
    res.json({ ...payload, scheduler: scheduler.getStatus() });
  } catch (err: any) {
    console.error("Error generating dashboard summary:", err);
    res.status(500).json({ error: err.message });
  }
});

async function getMovieTimeline(sessionIds: number[]) {
  const timelineRes = await query(
    `SELECT
      date_trunc('minute', ss.collected_at) as timeline_time,
      SUM(GREATEST(0, ss.unavailable_seats - COALESCE(sb.blocked_count, 0))) as total_unavailable,
      SUM(ss.available_seats) as total_available,
      SUM(ss.sellable_seats) as total_sellable,
      COUNT(DISTINCT ss.session_id) as active_sessions,
      COALESCE(SUM(st.newly_unavailable), 0) as newly_unavailable,
      COALESCE(SUM(st.newly_available), 0) as newly_available,
      COALESCE(AVG(st.sales_velocity_proxy), 0) as avg_velocity
     FROM seat_snapshots ss
     JOIN sessions s ON ss.session_id = s.id
     LEFT JOIN rooms r ON s.room_id = r.id
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int as blocked_count
       FROM room_structural_blocks rsb
       WHERE rsb.theater_room_uuid = r.external_id
         AND rsb.first_observed_at::date <= NULLIF(s.operational_date, '')::date
         AND (rsb.removed_at IS NULL OR rsb.removed_at::date > NULLIF(s.operational_date, '')::date)
     ) sb ON true
     LEFT JOIN seat_transitions st ON st.curr_snapshot_id = ss.id
     WHERE ss.session_id = ANY($1::int[])
     GROUP BY date_trunc('minute', ss.collected_at)
     ORDER BY timeline_time ASC;`,
    [sessionIds]
  );

  let runningCumulativeSales = 0;
  return timelineRes.rows.map((row) => {
    const sellable = parseInt(row.total_sellable, 10) || 0;
    const unavail = parseInt(row.total_unavailable, 10) || 0;
    const newlyUnavail = parseInt(row.newly_unavailable, 10) || 0;
    runningCumulativeSales += newlyUnavail;
    return {
      timestamp: new Date(row.timeline_time).toISOString(),
      time_label: new Date(row.timeline_time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Lisbon" }),
      total_unavailable: unavail,
      total_available: parseInt(row.total_available, 10) || 0,
      total_sellable: sellable,
      occupancy_proxy: sellable > 0 ? unavail / sellable : 0,
      newly_unavailable: newlyUnavail,
      newly_available: parseInt(row.newly_available, 10) || 0,
      sales_velocity_proxy: parseFloat(row.avg_velocity) || 0,
      sessions_count: parseInt(row.active_sessions, 10) || 0,
      cumulative_sales_proxy: runningCumulativeSales,
    };
  });
}

// Movie detailed metrics: Overview (current sessions only), timeline graphs, sessions list, cinema breakdown
apiRouter.get("/movies/:id/detail", async (req, res) => {
  try {
    const movieId = parseInt(req.params.id, 10);
    if (isNaN(movieId)) {
      return res.status(400).json({ error: "Invalid movie ID" });
    }
    const includeTimeline = req.query.timeline !== "false";
    const timelineOnly = req.query.only === "timeline";
    const cacheKey = `movie:${movieId}:detail:${includeTimeline}`;
    if (!timelineOnly && !shouldBypassCache(req)) {
      const cached = getCached<any>(cacheKey);
      if (cached) return res.json(cached);
    }

    // 1. Fetch movie metadata
    const movieRes = await query("SELECT * FROM movies WHERE id = $1;", [movieId]);
    if (movieRes.rows.length === 0) {
      return res.status(404).json({ error: "Movie not found" });
    }
    const movie = movieRes.rows[0];

    // 2. Fetch all sessions (both current and historical) for this movie
    const sessionsRes = await query(
      `SELECT 
        s.id as session_id,
        s.external_session_id,
        s.starts_at,
        s.operational_date,
        s.format,
        s.description,
        s.active,
        s.seats_last_captured_at,
        c.id as cinema_id,
        c.name as cinema_name,
        c.city as cinema_city,
        c.region as cinema_region,
        r.id as room_id,
        r.name as room_name,
        r.capacity as room_capacity,
        COALESCE(sb.blocked_count, 0)::int as structural_blocked_seats
       FROM sessions s
       JOIN cinemas c ON s.cinema_id = c.id
       LEFT JOIN rooms r ON s.room_id = r.id
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int as blocked_count
         FROM room_structural_blocks rsb
         WHERE rsb.theater_room_uuid = r.external_id
           AND rsb.first_observed_at::date <= NULLIF(s.operational_date, '')::date
           AND (rsb.removed_at IS NULL OR rsb.removed_at::date > NULLIF(s.operational_date, '')::date)
       ) sb ON true
       WHERE s.movie_id = $1
       ORDER BY c.name ASC, s.starts_at ASC;`,
      [movieId]
    );
    const sessions = sessionsRes.rows;
    const sessionIds = sessions.map((s) => s.session_id);

    if (sessionIds.length === 0) {
      if (timelineOnly) return res.json({ timeline: [] });
      return res.json({
        movie,
        overview: {
          sessions_count: 0,
          cinemas_count: 0,
          sellable_capacity: 0,
          available_seats: 0,
          unavailable_seats: 0,
          occupancy_proxy: 0,
          newly_unavailable: 0,
          estimated_revenue: 0,
          latest_update: null,
        },
        timeline: [],
        sessions: [],
        cinemas: [],
      });
    }

    if (timelineOnly) {
      return res.json({ timeline: await getMovieTimeline(sessionIds) });
    }

    // 3. Get latest snapshot for each session
    const latestSnapsRes = await query(
      `SELECT DISTINCT ON (session_id)
        id as snapshot_id,
        session_id,
        collected_at,
        total_seats,
        sellable_seats,
        available_seats,
        unavailable_seats,
        safety_seats,
        unknown_seats,
        occupancy_proxy,
        invariant_valid,
        source
       FROM seat_snapshots
       WHERE session_id = ANY($1::int[])
       ORDER BY session_id, collected_at DESC;`,
      [sessionIds]
    );
    const latestSnapsMap = new Map<number, any>();
    for (const snap of latestSnapsRes.rows) {
      latestSnapsMap.set(snap.session_id, snap);
    }

    // 4. Ticket prices for sessions
    const ticketPricesRes = await query(
      `SELECT session_id, ticket_type, price, is_default, seats_count FROM session_ticket_prices
       WHERE session_id = ANY($1::int[]) AND price > 0;`,
      [sessionIds]
    );
    const pricesBySession = new Map<number, any[]>();
    for (const tp of ticketPricesRes.rows) {
      if (!pricesBySession.has(tp.session_id)) {
        pricesBySession.set(tp.session_id, []);
      }
      pricesBySession.get(tp.session_id)!.push(tp);
    }

    // 5. Aggregate overview metrics ONLY FOR CURRENT/FUTURE SESSIONS
    const nowThreshold = new Date(Date.now() - 30 * 60 * 1000); // 30 mins ago
    let sellableCapacity = 0;
    let availableSeats = 0;
    let unavailableSeats = 0;
    let totalEstimatedRev = 0;
    let currentSessionsCount = 0;
    let latestUpdate: Date | null = null;
    const cinemaMap = new Map<number, any>();

    const enrichedSessions = sessions.map((sess) => {
      const snap = latestSnapsMap.get(sess.session_id);
      const prices = pricesBySession.get(sess.session_id) || [];
      
      const sellable = snap ? snap.sellable_seats : 0;
      const available = snap ? snap.available_seats : 0;
      const rawUnavailable = snap ? snap.unavailable_seats : 0;
      const blocked = Number(sess.structural_blocked_seats || 0);
      const unavailable = Math.max(0, rawUnavailable - blocked);
      const occProxy = sellable > 0 ? unavailable / sellable : 0;
      const invValid = snap ? snap.invariant_valid : true;
      const snapTime = snap ? snap.collected_at : null;

      const startsAtDate = sess.starts_at ? new Date(sess.starts_at) : null;
      const isCurrent = Boolean(sess.active && (!startsAtDate || startsAtDate >= nowThreshold));

      if (snapTime && (!latestUpdate || new Date(snapTime) > latestUpdate)) {
        latestUpdate = new Date(snapTime);
      }

      // Ticket prices calculation via canonical resolver
      const avgPrice = resolveSessionUnitPriceJs(sess.format, prices);
      const sessionRev = unavailable * avgPrice;

      if (isCurrent) {
        currentSessionsCount += 1;
        sellableCapacity += sellable;
        availableSeats += available;
        unavailableSeats += unavailable;
        totalEstimatedRev += sessionRev;

        if (!cinemaMap.has(sess.cinema_id)) {
          cinemaMap.set(sess.cinema_id, {
            cinema_id: sess.cinema_id,
            cinema_name: sess.cinema_name,
            city: sess.cinema_city,
            region: sess.cinema_region,
            sessions_count: 0,
            sellable_capacity: 0,
            available_seats: 0,
            unavailable_seats: 0,
            estimated_revenue: 0,
          });
        }
        const cin = cinemaMap.get(sess.cinema_id);
        cin.sessions_count += 1;
        cin.sellable_capacity += sellable;
        cin.available_seats += available;
        cin.unavailable_seats += unavailable;
        cin.estimated_revenue += sessionRev;
      }

      return {
        session_id: sess.session_id,
        external_session_id: sess.external_session_id,
        cinema_name: sess.cinema_name,
        cinema_city: sess.cinema_city,
        room_name: sess.room_name || "Sala",
        starts_at: sess.starts_at,
        operational_date: sess.operational_date,
        format: sess.format || "2D",
        sellable_seats: sellable,
        available_seats: available,
        unavailable_seats: unavailable,
        effective_unavailable_seats: unavailable,
        structural_blocked_seats: Number(sess.structural_blocked_seats || 0),
        occupancy_proxy: occProxy,
        invariant_valid: invValid,
        estimated_revenue: Math.round(sessionRev * 100) / 100,
        ticket_prices: prices,
        latest_update: snapTime ? new Date(snapTime).toISOString() : null,
        seats_last_captured_at: sess.seats_last_captured_at
          ? new Date(sess.seats_last_captured_at).toISOString()
          : (snapTime ? new Date(snapTime).toISOString() : null),
        is_current: isCurrent,
      };
    });

    const cinemaBreakdown = Array.from(cinemaMap.values()).map((cin) => ({
      ...cin,
      occupancy_proxy: cin.sellable_capacity > 0 ? cin.unavailable_seats / cin.sellable_capacity : 0,
      estimated_revenue: Math.round(cin.estimated_revenue * 100) / 100,
    }));

    // 6. Timeline is loaded separately by the frontend to keep first render fast
    const timeline = includeTimeline ? await getMovieTimeline(sessionIds) : [];
    const totalNewlyUnavailable = timeline.reduce((acc, t) => acc + t.newly_unavailable, 0);

    const payload = setCached(cacheKey, {
      movie,
      overview: {
        sessions_count: currentSessionsCount,
        cinemas_count: cinemaBreakdown.length,
        sellable_capacity: sellableCapacity,
        available_seats: availableSeats,
        unavailable_seats: unavailableSeats,
        occupancy_proxy: sellableCapacity > 0 ? unavailableSeats / sellableCapacity : 0,
        newly_unavailable: totalNewlyUnavailable,
        estimated_revenue: Math.round(totalEstimatedRev * 100) / 100,
        latest_update: latestUpdate ? latestUpdate.toISOString() : null,
      },
      timeline,
      sessions: enrichedSessions,
      cinemas: cinemaBreakdown,
    }, 60000);
    res.json(payload);
  } catch (err: any) {
    console.error("Error fetching movie details:", err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sessions/:id/history - Session-level chronological tracking history
apiRouter.get("/sessions/:id/history", async (req, res) => {
  try {
    const sessionId = parseInt(req.params.id, 10);
    if (isNaN(sessionId)) {
      return res.status(400).json({ error: "Invalid session ID" });
    }

    // 1. Fetch session details
    const sessionRes = await query(
      `SELECT 
        s.id as session_id,
        s.external_session_id,
        s.starts_at,
        s.operational_date,
        s.format,
        s.description,
        s.active,
        s.seats_last_captured_at,
        c.id as cinema_id,
        c.name as cinema_name,
        c.city as cinema_city,
        r.id as room_id,
        r.name as room_name,
        r.capacity as room_capacity,
        m.id as movie_id,
        m.title as movie_title,
        COALESCE(sb.blocked_count, 0)::int as structural_blocked_seats
       FROM sessions s
       JOIN cinemas c ON s.cinema_id = c.id
       JOIN movies m ON s.movie_id = m.id
       LEFT JOIN rooms r ON s.room_id = r.id
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int as blocked_count
         FROM room_structural_blocks rsb
         WHERE rsb.theater_room_uuid = r.external_id
           AND rsb.first_observed_at::date <= NULLIF(s.operational_date, '')::date
           AND (rsb.removed_at IS NULL OR rsb.removed_at::date > NULLIF(s.operational_date, '')::date)
       ) sb ON true
       WHERE s.id = $1;`,
      [sessionId]
    );

    if (sessionRes.rows.length === 0) {
      return res.status(404).json({ error: "Session not found" });
    }
    const sess = sessionRes.rows[0];

    // 2. Fetch latest snapshot
    const latestSnapRes = await query(
      `SELECT * FROM seat_snapshots WHERE session_id = $1 ORDER BY collected_at DESC LIMIT 1;`,
      [sessionId]
    );
    const latestSnap = latestSnapRes.rows[0] || null;

    // 3. Fetch all snapshots chronologically (oldest -> newest) with transition deltas and historical blocked count
    const snapshotsRes = await query(
      `SELECT 
        ss.id,
        ss.collected_at,
        ss.total_seats,
        ss.sellable_seats,
        ss.available_seats,
        ss.unavailable_seats,
        ss.safety_seats,
        ss.unknown_seats,
        ss.occupancy_proxy,
        ss.invariant_valid,
        COALESCE(st.newly_unavailable, 0) as newly_unavailable,
        COALESCE(st.newly_available, 0) as newly_available,
        COALESCE(st.sales_velocity_proxy, 0) as sales_velocity_proxy,
        COALESCE(sb.blocked_count, 0)::int as structural_blocked_seats
       FROM seat_snapshots ss
       JOIN sessions s ON ss.session_id = s.id
       LEFT JOIN rooms r ON s.room_id = r.id
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int as blocked_count
         FROM room_structural_blocks rsb
         WHERE rsb.theater_room_uuid = r.external_id
           AND rsb.first_observed_at <= ss.collected_at
           AND (rsb.removed_at IS NULL OR rsb.removed_at > ss.collected_at)
       ) sb ON true
       LEFT JOIN seat_transitions st ON st.curr_snapshot_id = ss.id
       WHERE ss.session_id = $1
       ORDER BY ss.collected_at ASC;`,
      [sessionId]
    );

    const latestUnavailable = latestSnap ? Number(latestSnap.unavailable_seats) : 0;
    const latestBlocked = Number(sess.structural_blocked_seats || 0);
    const latestEffective = Math.max(0, latestUnavailable - latestBlocked);

    res.json({
      session: {
        session_id: sess.session_id,
        external_session_id: sess.external_session_id,
        cinema_name: sess.cinema_name,
        cinema_city: sess.cinema_city,
        room_name: sess.room_name || "Sala",
        format: sess.format || "2D",
        starts_at: sess.starts_at,
        operational_date: sess.operational_date,
        sellable_capacity: latestSnap ? latestSnap.sellable_seats : (sess.room_capacity || 0),
        available_seats: latestSnap ? latestSnap.available_seats : 0,
        unavailable_seats: latestUnavailable,
        structural_blocked_seats: latestBlocked,
        effective_unavailable_seats: latestEffective,
        occupancy_proxy: latestSnap ? latestSnap.occupancy_proxy : 0,
        latest_collected_at: latestSnap ? latestSnap.collected_at : null,
        seats_last_captured_at: sess.seats_last_captured_at
          ? new Date(sess.seats_last_captured_at).toISOString()
          : (latestSnap ? new Date(latestSnap.collected_at).toISOString() : null),
        movie_title: sess.movie_title,
      },
      snapshots: snapshotsRes.rows.map((s) => {
        const rawUnavail = Number(s.unavailable_seats);
        const blocked = Number(s.structural_blocked_seats || 0);
        const effective = Math.max(0, rawUnavail - blocked);
        return {
          id: s.id,
          collected_at: new Date(s.collected_at).toISOString(),
          total_seats: s.total_seats,
          sellable_seats: s.sellable_seats,
          available_seats: s.available_seats,
          unavailable_seats: rawUnavail,
          structural_blocked_seats: blocked,
          effective_unavailable_seats: effective,
          safety_seats: s.safety_seats,
          unknown_seats: s.unknown_seats,
          occupancy_proxy: parseFloat(s.occupancy_proxy) || 0,
          invariant_valid: Boolean(s.invariant_valid),
          newly_unavailable: parseInt(s.newly_unavailable, 10) || 0,
          newly_available: parseInt(s.newly_available, 10) || 0,
          sales_velocity_proxy: parseFloat(s.sales_velocity_proxy) || 0,
        };
      }),
    });
  } catch (err: any) {
    console.error("Error fetching session history:", err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sessions/:id/seat-map - Per-session seat-map visualization layout & states
apiRouter.get("/sessions/:id/seat-map", async (req, res) => {
  try {
    const sessionId = parseInt(req.params.id, 10);
    if (isNaN(sessionId)) {
      return res.status(400).json({ error: "Invalid session ID" });
    }
    const requestedDate = req.query.date ? String(req.query.date).trim() : null;

    // 1. Fetch session details
    const sessionRes = await query(
      `SELECT 
        s.id as session_id,
        s.external_session_id,
        s.starts_at,
        s.operational_date,
        s.format,
        s.seats_last_captured_at,
        c.name as cinema_name,
        r.name as room_name,
        r.external_id as room_external_id,
        m.title as movie_title
       FROM sessions s
       JOIN cinemas c ON s.cinema_id = c.id
       JOIN movies m ON s.movie_id = m.id
       LEFT JOIN rooms r ON s.room_id = r.id
       WHERE s.id = $1;`,
      [sessionId]
    );

    if (sessionRes.rows.length === 0) {
      return res.status(404).json({ error: "Session not found" });
    }
    const sess = sessionRes.rows[0];

    // 2. Find last seat_snapshot with physical seat_states for this session
    // Always prefer the latest available map (fixes midnight-edge case where overnight purge
    // could have removed the last capture of a session spanning midnight)
    let snapshotRes;
    if (requestedDate) {
      snapshotRes = await query(
        `SELECT ss.* FROM seat_snapshots ss
         WHERE ss.session_id = $1
           AND (DATE(ss.collected_at AT TIME ZONE 'Europe/Lisbon')::text = $2 OR DATE(ss.collected_at)::text = $2)
           AND EXISTS (SELECT 1 FROM seat_states st WHERE st.snapshot_id = ss.id)
         ORDER BY ss.collected_at DESC LIMIT 1;`,
        [sessionId, requestedDate]
      );
    }

    // Fallback to latest available map regardless of date (handles midnight-edge and purged dates)
    if (!snapshotRes || snapshotRes.rows.length === 0) {
      snapshotRes = await query(
        `SELECT ss.* FROM seat_snapshots ss
         WHERE ss.session_id = $1
           AND EXISTS (SELECT 1 FROM seat_states st WHERE st.snapshot_id = ss.id)
         ORDER BY ss.collected_at DESC LIMIT 1;`,
        [sessionId]
      );
    }

    // Fallback: If no snapshots with seat states exist (e.g. purged historical sessions or lightweight-only runs)
    if (!snapshotRes || snapshotRes.rows.length === 0) {
      snapshotRes = await query(
        `SELECT * FROM seat_snapshots WHERE session_id = $1 ORDER BY collected_at DESC LIMIT 1;`,
        [sessionId]
      );
    }

    if (snapshotRes.rows.length === 0) {
      return res.json({
        session: {
          session_id: sess.session_id,
          external_session_id: sess.external_session_id,
          starts_at: sess.starts_at,
          operational_date: sess.operational_date,
          movie_title: sess.movie_title,
          cinema_name: sess.cinema_name,
          room_name: sess.room_name || "Sala",
          format: sess.format || "2D",
          snapshot_collected_at: null,
          seats_last_captured_at: sess.seats_last_captured_at ? new Date(sess.seats_last_captured_at).toISOString() : null,
          snapshot_id: null,
          total_seats: 0,
          sold_count: 0,
          blocked_count: 0,
          free_count: 0,
          safety_count: 0,
          accessible_count: 0,
        },
        seats: []
      });
    }

    const snapshot = snapshotRes.rows[0];

    // 3. Fetch seat states for this snapshot, joining room_seats for static seat attributes and room_structural_blocks
    const seatStatesRes = await query(
      `SELECT 
        st.id,
        rs.queue,
        rs.row_num as "row",
        rs.col_num as col,
        rs.seat_number,
        rs.stable_seat_key,
        st.is_seat,
        st.is_available,
        rs.is_safety_seat,
        rs.is_premium,
        rs.is_vip,
        rs.is_love_seat,
        rs.is_handicapped,
        st.state,
        (rsb.stable_seat_key IS NOT NULL) as is_blocked
       FROM seat_states st
       JOIN room_seats rs ON rs.id = st.room_seat_id
       LEFT JOIN room_structural_blocks rsb 
          ON rsb.theater_room_uuid = COALESCE(rs.theater_room_uuid, $1)
        AND rsb.stable_seat_key = rs.stable_seat_key
        AND rsb.first_observed_at <= $3
        AND (rsb.removed_at IS NULL OR rsb.removed_at > $3)
       WHERE st.snapshot_id = $2
       ORDER BY rs.row_num ASC, rs.col_num ASC, rs.seat_number ASC;`,
      [sess.room_external_id || "", snapshot.id, snapshot.collected_at]
    );

    let sold_count = 0;
    let blocked_count = 0;
    let free_count = 0;
    let safety_count = 0;
    let accessible_count = 0;
    let total_seats = 0;

    const classifiedSeats = seatStatesRes.rows.map((seat) => {
      const isSeat = Boolean(seat.is_seat);
      const isAvailable = Boolean(seat.is_available);
      const isSafety = Boolean(seat.is_safety_seat);
      const isBlocked = Boolean(seat.is_blocked);
      const isHandicapped = Boolean(seat.is_handicapped);

      let classification: "safety" | "blocked" | "sold" | "free";
      if (isSafety) {
        classification = "safety";
      } else if (!isAvailable && isBlocked) {
        classification = "blocked";
      } else if (!isAvailable) {
        classification = "sold";
      } else {
        classification = "free";
      }

      if (isSeat) {
        total_seats++;
        if (isHandicapped) accessible_count++;
        if (classification === "safety") safety_count++;
        else if (classification === "blocked") blocked_count++;
        else if (classification === "sold") sold_count++;
        else if (classification === "free") free_count++;
      }

      return {
        id: seat.id,
        queue: seat.queue || "",
        row: Number(seat.row) || 0,
        col: Number(seat.col) || 0,
        seat_number: Number(seat.seat_number) || 0,
        stable_seat_key: seat.stable_seat_key,
        is_seat: isSeat,
        is_available: isAvailable,
        is_handicapped: isHandicapped,
        is_safety_seat: isSafety,
        is_premium: Boolean(seat.is_premium),
        is_vip: Boolean(seat.is_vip),
        is_love_seat: Boolean(seat.is_love_seat),
        state: seat.state,
        is_blocked: isBlocked,
        classification,
        is_accessible: isHandicapped,
      };
    });

    // If seat_states were purged or not captured, populate counts from the aggregate snapshot record
    if (classifiedSeats.length === 0 && snapshot) {
      total_seats = Number(snapshot.total_seats || snapshot.sellable_seats || 0);
      free_count = Number(snapshot.available_seats || 0);
      sold_count = Number(snapshot.unavailable_seats || 0);
      safety_count = Number(snapshot.safety_seats || 0);
    }

    return res.json({
      session: {
        session_id: sess.session_id,
        external_session_id: sess.external_session_id,
        starts_at: sess.starts_at,
        operational_date: sess.operational_date,
        movie_title: sess.movie_title,
        cinema_name: sess.cinema_name,
        room_name: sess.room_name || "Sala",
        format: sess.format || "2D",
        snapshot_collected_at: snapshot.collected_at ? new Date(snapshot.collected_at).toISOString() : null,
        seats_last_captured_at: sess.seats_last_captured_at
          ? new Date(sess.seats_last_captured_at).toISOString()
          : (snapshot.collected_at ? new Date(snapshot.collected_at).toISOString() : null),
        snapshot_id: snapshot.id,
        total_seats,
        sold_count,
        blocked_count,
        free_count,
        safety_count,
        accessible_count,
      },
      seats: classifiedSeats,
    });
  } catch (err: any) {
    console.error("Error fetching seat map:", err);
    return res.status(500).json({ error: err.message });
  }
});

// Collection monitoring and status
apiRouter.get("/collector/status", async (req, res) => {
  try {
    const currentOpDate = getOperationalDateStr();
    const [recentRunsRes, totalSnapshotsRes, totalStatesRes, totalTransitionsRes, formatHealthRes, lastSeatRunRes] =
      await Promise.all([
        query(`SELECT * FROM collection_runs ORDER BY started_at DESC LIMIT 20;`),
        query(`SELECT COUNT(*) as count FROM seat_snapshots;`),
        query(`
          SELECT COALESCE(
            NULLIF(reltuples::bigint, -1),
            (SELECT COUNT(*) FROM seat_states)
          ) AS count
          FROM pg_class
          WHERE relname = 'seat_states';
        `),
        query(`SELECT COUNT(*) as count FROM seat_transitions;`),
        query(`
          SELECT 
            fdh.format_external_id,
            fdh.movie_title,
            fdh.consecutive_failures,
            fdh.last_success_at,
            fdh.last_failure_at,
            fdh.last_failure_detail,
            COALESCE(parent.id, m.id, m_title.id) AS movie_id,
            COALESCE(parent.title, m.title, m_title.title) AS parent_movie_title,
            COALESCE(parent.tracking_enabled, m.tracking_enabled, m_title.tracking_enabled, false) AS tracking_enabled,
            COALESCE(parent.tracking_end_date, m.tracking_end_date, m_title.tracking_end_date) AS tracking_end_date
          FROM format_discovery_health fdh
          LEFT JOIN movies m ON fdh.format_external_id = m.external_id
          LEFT JOIN movies m_title ON m.id IS NULL AND LOWER(TRIM(fdh.movie_title)) = LOWER(TRIM(m_title.title))
          LEFT JOIN movies parent ON COALESCE(m.merged_into_movie_id, m_title.merged_into_movie_id) = parent.id
          WHERE COALESCE(parent.tracking_enabled, m.tracking_enabled, m_title.tracking_enabled, false) = true
            AND (
              COALESCE(parent.tracking_end_date, m.tracking_end_date, m_title.tracking_end_date) IS NULL
              OR COALESCE(parent.tracking_end_date, m.tracking_end_date, m_title.tracking_end_date) >= $1
            )
          ORDER BY fdh.consecutive_failures DESC, fdh.last_failure_at DESC NULLS LAST;
        `, [currentOpDate]),
        query<{ started_at: Date }>(
          `SELECT started_at FROM collection_runs 
           WHERE detailed_seats_captured = true AND status = 'SUCCESS' 
           ORDER BY started_at DESC LIMIT 1;`
        ),
      ]);

    const active = getActiveProgress();

    res.json({
      scheduler: scheduler.getStatus(),
      active_progress: active.progress,
      is_collecting: active.isCollecting,
      recent_runs: recentRunsRes.rows,
      format_health: formatHealthRes.rows,
      totals: {
        snapshots: parseInt(totalSnapshotsRes.rows[0]?.count, 10) || 0,
        individual_seat_states: parseInt(totalStatesRes.rows[0]?.count, 10) || 0,
        transitions_recorded: parseInt(totalTransitionsRes.rows[0]?.count, 10) || 0,
        seats_last_captured_at: lastSeatRunRes.rows[0]?.started_at ? new Date(lastSeatRunRes.rows[0].started_at).toISOString() : null,
      },
    });
  } catch (err: any) {
    console.error("Error fetching collector status:", err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/collector/retention-purge - Manually or scheduled trigger 45-day retention purge
apiRouter.post("/collector/retention-purge", async (req, res) => {
  try {
    const days = req.body?.days !== undefined ? Number(req.body.days) : 45;
    const dryRun = Boolean(req.body?.dryRun);
    const result = await executeRetentionPurge({ retentionDays: days, dryRun });
    res.json(result);
  } catch (err: any) {
    console.error("Error executing retention purge:", err);
    res.status(500).json({ error: err.message || String(err) });
  }
});

// GET /api/collector/retention-bloat - Inspect dead tuple bloat on granular tables
apiRouter.get("/collector/retention-bloat", async (req, res) => {
  try {
    const bloat = await getGranularTablesBloat();
    res.json({ bloat });
  } catch (err: any) {
    console.error("Error checking retention bloat:", err);
    res.status(500).json({ error: err.message || String(err) });
  }
});

// GET /api/collector/format-health
apiRouter.get("/collector/format-health", async (req, res) => {
  try {
    const currentOpDate = getOperationalDateStr();
    const includeAll = req.query.all === "true";
    let sql = `
      SELECT 
        fdh.format_external_id,
        fdh.movie_title,
        fdh.consecutive_failures,
        fdh.last_success_at,
        fdh.last_failure_at,
        fdh.last_failure_detail,
        COALESCE(parent.id, m.id, m_title.id) AS movie_id,
        COALESCE(parent.title, m.title, m_title.title) AS parent_movie_title,
        COALESCE(parent.tracking_enabled, m.tracking_enabled, m_title.tracking_enabled, false) AS tracking_enabled,
        COALESCE(parent.tracking_end_date, m.tracking_end_date, m_title.tracking_end_date) AS tracking_end_date
      FROM format_discovery_health fdh
      LEFT JOIN movies m ON fdh.format_external_id = m.external_id
      LEFT JOIN movies m_title ON m.id IS NULL AND LOWER(TRIM(fdh.movie_title)) = LOWER(TRIM(m_title.title))
      LEFT JOIN movies parent ON COALESCE(m.merged_into_movie_id, m_title.merged_into_movie_id) = parent.id
    `;
    const params: any[] = [];
    if (!includeAll) {
      sql += `
        WHERE COALESCE(parent.tracking_enabled, m.tracking_enabled, m_title.tracking_enabled, false) = true
          AND (
            COALESCE(parent.tracking_end_date, m.tracking_end_date, m_title.tracking_end_date) IS NULL
            OR COALESCE(parent.tracking_end_date, m.tracking_end_date, m_title.tracking_end_date) >= $1
          )
      `;
      params.push(currentOpDate);
    }
    sql += ` ORDER BY fdh.consecutive_failures DESC, fdh.last_failure_at DESC NULLS LAST;`;

    const resRows = await query(sql, params);
    res.json({ format_health: resRows.rows, operational_date: currentOpDate });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/collector/progress - Real-time progress monitoring endpoint
apiRouter.get("/collector/progress", (req, res) => {
  const active = getActiveProgress();
  res.json({
    isCollecting: active.isCollecting,
    progress: active.progress,
  });
});

// Manual trigger for collector run
apiRouter.post("/collector/trigger", async (req, res) => {
  try {
    const active = getActiveProgress();
    if (active.isCollecting) {
      return res.status(409).json({
        success: false,
        message: "Collection run is already in progress",
        progress: active.progress,
      });
    }

    // Initiate run in background if not already collecting
    scheduler.triggerRun("MANUAL").catch((err) => {
      console.error("Background trigger error:", err);
    });
    res.json({ success: true, message: "Collection run started in background", status: scheduler.getStatus() });
  } catch (err: any) {
    console.error("Error triggering manual collection:", err);
    res.status(500).json({ error: err.message });
  }
});

// Diagnostic endpoint to analyze root causes of FAILED/PARTIAL collection runs
apiRouter.get("/collector/diagnostics", async (req, res) => {
  try {
    const days = req.query.days ? parseInt(req.query.days as string, 10) : 14;
    const report = await runDiagnostics(days);
    res.json({ success: true, ...report });
  } catch (err: any) {
    console.error("Error generating collection diagnostics:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Secure HTTP collection trigger endpoint for Render Cron or external scheduler
apiRouter.post("/collector/cron", async (req, res) => {
  try {
    const authHeader = req.headers.authorization || (req.headers["authorization"] as string | undefined);
    const expectedSecret = process.env.COLLECTOR_CRON_SECRET;

    if (!expectedSecret) {
      console.error("[CRON] COLLECTOR_CRON_SECRET environment variable is not configured on server.");
      return res.status(401).json({ error: "Unauthorized: Missing cron secret configuration" });
    }

    const match = authHeader ? authHeader.match(/^Bearer\s+(.+)$/i) : null;
    const token = match ? match[1].trim() : null;

    if (!token || token !== expectedSecret) {
      console.warn("[CRON] Unauthorized request to /api/collector/cron: invalid or missing bearer token.");
      return res.status(401).json({ error: "Unauthorized" });
    }

    console.log("[CRON] Authorized collection cron trigger received. Checking active progress...");
    const active = getActiveProgress();
    if (active.isCollecting) {
      return res.status(409).json({
        success: false,
        message: "Collection run is already in progress",
        progress: active.progress,
      });
    }

    const runId = `cron-${Date.now()}`;
    console.log(`[CRON] Executing collection run ${runId} asynchronously in background...`);

    // Execute asynchronously in the background WITHOUT await
    executeCollectionRun({ triggerSource: "CRON", runId }).catch((err) => {
      console.error("Background run error:", err);
    });

    // Trigger retention purge during overnight maintenance window (03:00-05:00 Lisbon time)
    // This replaces the scheduler-based purge which doesn't run in production
    const lisbonHour = parseInt(
      new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Lisbon", hour: "numeric", hour12: false }).format(new Date()),
      10
    );
    if (lisbonHour >= 3 && lisbonHour <= 5) {
      console.log(`[CRON] Overnight maintenance window (Lisbon hour ${lisbonHour}): triggering 45-day retention purge...`);
      // Import executeRetentionPurge dynamically to avoid circular deps
      const { executeRetentionPurge } = await import("./retention");
      executeRetentionPurge({ retentionDays: 45 }).catch((err) => {
        console.error("[CRON] Error executing overnight retention purge:", err);
      });
    }

    return res.status(200).json({
      success: true,
      message: "Collection run started for today's sessions",
      runId,
    });
  } catch (err: any) {
    console.error("[CRON] Error starting collection run via /api/collector/cron:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Internal server error during data collection",
    });
  }
});

// POST /api/collector/room-baseline-blocks - Trigger structural seat block calculation
apiRouter.post("/collector/room-baseline-blocks", async (req, res) => {
  try {
    console.log("[API] Triggering room structural baseline block calculation...");
    const force = req.body?.force !== undefined ? Boolean(req.body.force) : true;
    const intervalHours = req.body?.intervalHours ? Number(req.body.intervalHours) : 6;
    const result = await computeRoomStructuralBlocks({ force, intervalHours });
    // Recalculate performance snapshots using updated structural block list
    const recalculatedCount = await recalculateAllPerformanceSnapshots();
    return res.json({
      success: true,
      message: result.skipped ? "Room structural baseline calculation skipped (too recent)" : "Room structural baseline calculation completed successfully",
      result,
      recalculatedSnapshots: recalculatedCount
    });
  } catch (err: any) {
    console.error("[API] Error calculating room baseline blocks:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/collector/room-baseline-blocks - Get current structural block list summary
apiRouter.get("/collector/room-baseline-blocks", async (req, res) => {
  try {
    const summaryRes = await query(`
      SELECT 
        rsb.theater_room_uuid,
        r.name as room_name,
        c.name as cinema_name,
        COUNT(*)::int as total_blocked_seats,
        array_agg(rsb.stable_seat_key) as blocked_seats,
        MIN(rsb.first_observed_at) as earliest_observed,
        MAX(rsb.last_observed_at) as latest_observed
      FROM room_structural_blocks rsb
      LEFT JOIN rooms r ON r.external_id = rsb.theater_room_uuid
      LEFT JOIN cinemas c ON r.cinema_id = c.id
      WHERE rsb.removed_at IS NULL
      GROUP BY rsb.theater_room_uuid, r.name, c.name
      ORDER BY total_blocked_seats DESC;
    `);
    
    const overallRes = await query(`
      SELECT COUNT(*)::int as total_blocked_seats, COUNT(DISTINCT theater_room_uuid)::int as total_rooms
      FROM room_structural_blocks
      WHERE removed_at IS NULL;
    `);

    const metaRes = await query(`
      SELECT last_computed_at FROM room_structural_blocks_meta WHERE id = 1;
    `).catch(() => ({ rows: [] }));

    const auditRes = await query(`
      SELECT 
        a.id,
        a.theater_room_uuid,
        r.name as room_name,
        c.name as cinema_name,
        a.stable_seat_key,
        a.action,
        a.reason,
        a.observed_count,
        a.qualifying_sessions,
        a.created_at
      FROM room_structural_blocks_audit_log a
      LEFT JOIN rooms r ON r.external_id = a.theater_room_uuid
      LEFT JOIN cinemas c ON r.cinema_id = c.id
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 100;
    `).catch(() => ({ rows: [] }));

    return res.json({
      success: true,
      totalRoomsWithBlocks: overallRes.rows[0]?.total_rooms || 0,
      totalBlockedSeats: overallRes.rows[0]?.total_blocked_seats || 0,
      lastComputedAt: metaRes.rows[0]?.last_computed_at || null,
      rooms: summaryRes.rows,
      recentAuditLogs: auditRes.rows
    });
  } catch (err: any) {
    console.error("[API] Error fetching room baseline blocks:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Helper functions for Lisbon timezone conversion & Theatrical Operational Day (6:00 AM Cutoff)
export function getOperationalDateStr(date: Date = new Date()): string {
  // 6:00 AM Lisbon Cutoff: Subtract 6 hours from timestamp, format in Europe/Lisbon
  const shifted = new Date(date.getTime() - 6 * 60 * 60 * 1000);
  return shifted.toLocaleDateString("en-CA", { timeZone: "Europe/Lisbon" });
}

export function parseLisbonLocalToUTC(operationalDateStr: string, timeStr: string): Date {
  const parts = timeStr.split(":");
  const hour = parseInt(parts[0], 10) || 0;
  const minute = parseInt(parts[1], 10) || 0;

  // Theatrical Operational Day: showtimes from 00:00:00 to 05:59:59 belong to the next calendar date
  let calendarDateStr = operationalDateStr;
  if (hour < 6) {
    const [y, m, d] = operationalDateStr.split("-").map((s) => parseInt(s, 10));
    const nextDay = new Date(Date.UTC(y, m - 1, d + 1));
    calendarDateStr = nextDay.toISOString().split("T")[0];
  }

  const paddedH = String(hour).padStart(2, "0");
  const paddedM = String(minute).padStart(2, "0");
  const naive = new Date(`${calendarDateStr}T${paddedH}:${paddedM}:00.000Z`);

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Lisbon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  const partsMap: Record<string, string> = {};
  for (const part of formatter.formatToParts(naive)) {
    if (part.type !== "literal") {
      partsMap[part.type] = part.value;
    }
  }

  let formattedHour = parseInt(partsMap.hour, 10);
  if (formattedHour === 24) formattedHour = 0;

  const lisbonAsUTC = new Date(
    Date.UTC(
      parseInt(partsMap.year, 10),
      parseInt(partsMap.month, 10) - 1,
      parseInt(partsMap.day, 10),
      formattedHour,
      parseInt(partsMap.minute, 10),
      parseInt(partsMap.second, 10)
    )
  );

  const offsetMs = lisbonAsUTC.getTime() - naive.getTime();
  return new Date(naive.getTime() - offsetMs);
}

function getPreviousDateStr(dateStr: string, daysBack: number): string {
  const [y, m, d] = dateStr.split("-").map((s) => parseInt(s, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - daysBack);
  return dt.toISOString().split("T")[0];
}

function getNextDateStr(dateStr: string, daysForward: number = 1): string {
  const [y, m, d] = dateStr.split("-").map((s) => parseInt(s, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + daysForward);
  return dt.toISOString().split("T")[0];
}

// Helper function to get or aggregate movie performance snapshots for multiple target points in time in batch
export async function getOrComputeMovieSnapshotsBatch(
  movieId: number,
  targets: Array<{ date: string; targetTs: Date }>
) {
  if (targets.length === 0) return [];

  const formattedTargets = targets.map((t, idx) => ({
    idx,
    op_date: t.date,
    target_ts: t.targetTs.toISOString(),
  }));

  // 1. Batch Cache Lookup (1 SQL Query)
  const cacheRes = await query(
    `WITH targets AS (
      SELECT 
        (elem->>'idx')::int AS target_idx,
        elem->>'op_date' AS op_date,
        (elem->>'target_ts')::timestamptz AS target_ts
      FROM jsonb_array_elements($2::jsonb) AS elem
    )
    SELECT 
      t.target_idx,
      t.op_date,
      t.target_ts,
      mps.id AS snap_id,
      mps.operational_date,
      mps.snapshot_timestamp,
      mps.showcount_total,
      mps.shows_started,
      mps.shows_completed,
      mps.shows_remaining,
      mps.sellable_capacity,
      mps.available_seats,
      mps.unavailable_seats,
      mps.occupancy_proxy,
      mps.estimated_admissions,
      mps.estimated_revenue,
      mps.revenue_per_show,
      mps.admissions_per_show,
      mps.newly_unavailable,
      mps.newly_available,
      mps.sales_velocity
    FROM targets t
    LEFT JOIN LATERAL (
      SELECT *
      FROM movie_performance_snapshots
      WHERE movie_id = $1
        AND operational_date = t.op_date
        AND snapshot_timestamp >= t.target_ts - INTERVAL '45 minutes'
        AND snapshot_timestamp <= t.target_ts
      ORDER BY snapshot_timestamp DESC
      LIMIT 1
    ) mps ON true;`,
    [movieId, JSON.stringify(formattedTargets)]
  );

  const results: any[] = new Array(targets.length);
  const missingTargets: Array<{ idx: number; op_date: string; target_ts: string }> = [];

  for (const row of cacheRes.rows) {
    const idx = Number(row.target_idx);
    if (row.snap_id !== null && row.snap_id !== undefined) {
      results[idx] = {
        date: row.operational_date,
        timestamp: row.snapshot_timestamp,
        time: new Date(row.snapshot_timestamp).toLocaleTimeString("pt-PT", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "Europe/Lisbon",
        }),
        showcount_total: Number(row.showcount_total),
        shows_started: Number(row.shows_started),
        shows_completed: Number(row.shows_completed),
        shows_remaining: Number(row.shows_remaining),
        sellable_capacity: Number(row.sellable_capacity),
        available_seats: Number(row.available_seats),
        unavailable_seats: Number(row.unavailable_seats),
        occupancy_proxy: Number(row.occupancy_proxy),
        estimated_admissions: Number(row.estimated_admissions),
        estimated_revenue: Number(row.estimated_revenue),
        revenue_per_show: Number(row.revenue_per_show),
        admissions_per_show: Number(row.admissions_per_show),
        newly_unavailable: Number(row.newly_unavailable),
        newly_available: Number(row.newly_available),
        sales_velocity: Number(row.sales_velocity),
        is_fallback: false,
      };
    } else {
      missingTargets.push({
        idx,
        op_date: targets[idx].date,
        target_ts: targets[idx].targetTs.toISOString(),
      });
    }
  }

  // 2. Fallback Batch Aggregation (1 SQL Query if missingTargets > 0)
  if (missingTargets.length > 0) {
    const aggRes = await query(
      `WITH missing_targets AS (
        SELECT 
          (elem->>'idx')::int AS target_idx,
          elem->>'op_date' AS op_date,
          (elem->>'target_ts')::timestamptz AS target_ts
        FROM jsonb_array_elements($2::jsonb) AS elem
      )
      SELECT 
        mt.target_idx,
        mt.op_date,
        mt.target_ts,
        agg.*
      FROM missing_targets mt
      CROSS JOIN LATERAL (
        WITH session_latest_snaps AS (
          SELECT DISTINCT ON (s.id)
            s.id as session_id,
            s.starts_at,
            s.format,
            ss.sellable_seats,
            ss.available_seats,
            ss.unavailable_seats,
            ss.occupancy_proxy,
            ss.collected_at,
            COALESCE(sb.blocked_count, 0)::int as structural_blocked_seats
          FROM sessions s
          JOIN seat_snapshots ss ON ss.session_id = s.id
          LEFT JOIN rooms r ON s.room_id = r.id
          LEFT JOIN LATERAL (
            SELECT COUNT(*)::int as blocked_count
            FROM room_structural_blocks rsb
            WHERE rsb.theater_room_uuid = r.external_id
              AND rsb.first_observed_at::date <= NULLIF(s.operational_date, '')::date
              AND (rsb.removed_at IS NULL OR rsb.removed_at::date > NULLIF(s.operational_date, '')::date)
          ) sb ON true
          WHERE s.movie_id = $1 
            AND (s.operational_date = mt.op_date OR TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD') = mt.op_date)
            AND ss.collected_at <= mt.target_ts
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
            AND st.transition_timestamp <= mt.target_ts
          ORDER BY st.session_id, st.transition_timestamp DESC
        ),
        ${getSessionPricesSqlCte()}
        SELECT 
          COUNT(sls.session_id) as showcount_total,
          COUNT(CASE WHEN sls.starts_at <= mt.target_ts THEN 1 END) as shows_started,
          COUNT(CASE WHEN sls.starts_at + INTERVAL '2 hours' <= mt.target_ts THEN 1 END) as shows_completed,
          COUNT(CASE WHEN sls.starts_at + INTERVAL '2 hours' > mt.target_ts THEN 1 END) as shows_remaining,
          COALESCE(SUM(sls.sellable_seats), 0) as sellable_capacity,
          COALESCE(SUM(sls.available_seats), 0) as available_seats,
          COALESCE(SUM(GREATEST(0, sls.unavailable_seats - sls.structural_blocked_seats)), 0) as unavailable_seats,
          COALESCE(SUM(st.newly_unavailable), 0) as newly_unavailable,
          COALESCE(SUM(st.newly_available), 0) as newly_available,
          COALESCE(SUM(st.sales_velocity_proxy), 0.0) as sales_velocity,
          COALESCE(SUM(GREATEST(0, sls.unavailable_seats - sls.structural_blocked_seats) * sp.resolved_unit_price), 0.0) as estimated_revenue
        FROM session_latest_snaps sls
        LEFT JOIN session_transitions st ON sls.session_id = st.session_id
        LEFT JOIN session_prices sp ON sls.session_id = sp.session_id
      ) agg;`,
      [movieId, JSON.stringify(missingTargets)]
    );

    const toInsert: any[] = [];
    const nowMs = Date.now();
    const fortyFiveMinMs = 45 * 60 * 1000;

    for (const row of aggRes.rows) {
      const idx = Number(row.target_idx);
      const targetTsObj = targets[idx].targetTs;
      const operationalDate = targets[idx].date;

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

      results[idx] = {
        date: operationalDate,
        timestamp: targetTsObj.toISOString(),
        time: targetTsObj.toLocaleTimeString("pt-PT", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "Europe/Lisbon",
        }),
        showcount_total: showcountTotal,
        shows_started: showsStarted,
        shows_completed: showsCompleted,
        shows_remaining: showsRemaining,
        sellable_capacity: sellableCapacity,
        available_seats: availableSeats,
        unavailable_seats: unavailableSeats,
        occupancy_proxy: occupancyProxy,
        estimated_admissions: estimatedAdmissions,
        estimated_revenue: estimatedRevenue,
        revenue_per_show: revenuePerShow,
        admissions_per_show: admissionsPerShow,
        newly_unavailable: newlyUnavailable,
        newly_available: newlyAvailable,
        sales_velocity: salesVelocity,
        is_fallback: true,
      };

      if (nowMs - targetTsObj.getTime() > fortyFiveMinMs) {
        toInsert.push({
          movie_id: movieId,
          operational_date: operationalDate,
          snapshot_timestamp: targetTsObj.toISOString(),
          showcount_total: showcountTotal,
          shows_started: showsStarted,
          shows_completed: showsCompleted,
          shows_remaining: showsRemaining,
          sellable_capacity: sellableCapacity,
          available_seats: availableSeats,
          unavailable_seats: unavailableSeats,
          occupancy_proxy: occupancyProxy,
          estimated_admissions: estimatedAdmissions,
          estimated_revenue: estimatedRevenue,
          revenue_per_show: revenuePerShow,
          admissions_per_show: admissionsPerShow,
          newly_unavailable: newlyUnavailable,
          newly_available: newlyAvailable,
          sales_velocity: salesVelocity,
        });
      }
    }

    // 3. Write-Through Batch Insert (1 SQL Query if toInsert > 0)
    if (toInsert.length > 0) {
      try {
        await query(
          `INSERT INTO movie_performance_snapshots (
            movie_id, operational_date, snapshot_timestamp,
            showcount_total, shows_started, shows_completed, shows_remaining,
            sellable_capacity, available_seats, unavailable_seats, occupancy_proxy,
            estimated_admissions, estimated_revenue, revenue_per_show, admissions_per_show,
            newly_unavailable, newly_available, sales_velocity
          )
          SELECT
            (elem->>'movie_id')::int,
            elem->>'operational_date',
            (elem->>'snapshot_timestamp')::timestamptz,
            (elem->>'showcount_total')::int,
            (elem->>'shows_started')::int,
            (elem->>'shows_completed')::int,
            (elem->>'shows_remaining')::int,
            (elem->>'sellable_capacity')::int,
            (elem->>'available_seats')::int,
            (elem->>'unavailable_seats')::int,
            (elem->>'occupancy_proxy')::double precision,
            (elem->>'estimated_admissions')::int,
            (elem->>'estimated_revenue')::numeric,
            (elem->>'revenue_per_show')::numeric,
            (elem->>'admissions_per_show')::numeric,
            (elem->>'newly_unavailable')::int,
            (elem->>'newly_available')::int,
            (elem->>'sales_velocity')::double precision
          FROM jsonb_array_elements($1::jsonb) AS elem;`,
          [JSON.stringify(toInsert)]
        );
      } catch (insertErr) {
        console.warn("[Cache Batch Write-Through] Failed batch insert:", insertErr);
      }
    }
  }

  return results;
}

// Single snapshot helper wrapping batch calculation for backwards compatibility
export async function getOrComputeMovieSnapshotAtTime(
  movieId: number,
  operationalDate: string,
  targetTimestamp: Date
) {
  const snaps = await getOrComputeMovieSnapshotsBatch(movieId, [
    { date: operationalDate, targetTs: targetTimestamp },
  ]);
  return snaps[0];
}

// 1. Fetch available historical operational dates for a movie
apiRouter.get("/movies/:id/history-dates", async (req, res) => {
  try {
    const movieId = parseInt(req.params.id, 10);
    if (isNaN(movieId)) return res.status(400).json({ error: "Invalid movie ID" });

    const todayStr = getOperationalDateStr();
    const datesRes = await query(
      `SELECT DISTINCT 
        COALESCE(NULLIF(s.operational_date, ''), TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD')) as date
       FROM sessions s
       WHERE s.movie_id = $1 AND s.starts_at IS NOT NULL
         AND COALESCE(NULLIF(s.operational_date, ''), TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD')) <= $2
       ORDER BY date DESC;`,
      [movieId, todayStr]
    );

    const dates = datesRes.rows.map((r) => r.date).filter(Boolean);
    res.json({ dates });
  } catch (err: any) {
    console.error("Error fetching movie history dates:", err);
    res.status(500).json({ error: err.message });
  }
});

// 2. Intraday sweep progression log for a specific date
apiRouter.get("/movies/:id/intraday-progression", async (req, res) => {
  try {
    const movieId = parseInt(req.params.id, 10);
    if (isNaN(movieId)) return res.status(400).json({ error: "Invalid movie ID" });

    const dateStr = (req.query.date as string) || getOperationalDateStr();

    const snapsRes = await query(
      `SELECT 
        id,
        movie_id,
        operational_date,
        snapshot_timestamp,
        showcount_total,
        shows_started,
        shows_completed,
        shows_remaining,
        sellable_capacity,
        available_seats,
        unavailable_seats,
        occupancy_proxy,
        estimated_admissions,
        estimated_revenue,
        revenue_per_show,
        admissions_per_show,
        newly_unavailable,
        newly_available,
        sales_velocity,
        created_at
       FROM movie_performance_snapshots
       WHERE movie_id = $1 AND operational_date = $2
       ORDER BY snapshot_timestamp ASC;`,
      [movieId, dateStr]
    );

    if (snapsRes.rows.length > 0) {
      const items = snapsRes.rows.map((s) => ({
        ...s,
        snapshot_timestamp: s.snapshot_timestamp,
        timestamp: s.snapshot_timestamp,
        time: new Date(s.snapshot_timestamp).toLocaleTimeString("pt-PT", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "Europe/Lisbon",
        }),
        showcount_total: Number(s.showcount_total),
        shows_started: Number(s.shows_started),
        shows_completed: Number(s.shows_completed),
        shows_remaining: Number(s.shows_remaining),
        sellable_capacity: Number(s.sellable_capacity),
        available_seats: Number(s.available_seats),
        unavailable_seats: Number(s.unavailable_seats),
        occupancy_proxy: Number(s.occupancy_proxy),
        estimated_admissions: Number(s.estimated_admissions),
        estimated_revenue: Number(s.estimated_revenue),
        revenue_per_show: Number(s.revenue_per_show),
        admissions_per_show: Number(s.admissions_per_show),
        newly_unavailable: Number(s.newly_unavailable),
        newly_available: Number(s.newly_available),
        sales_velocity: Number(s.sales_velocity),
      }));
      return res.json({ date: dateStr, items });
    }

    // Fallback if no pre-stored snapshots exist for this date: batch calculate for all distinct collected_at timestamps
    const timestampsRes = await query(
      `SELECT DISTINCT ss.collected_at
       FROM seat_snapshots ss
       JOIN sessions s ON ss.session_id = s.id
       WHERE s.movie_id = $1 
         AND (s.operational_date = $2 OR TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD') = $2)
       ORDER BY ss.collected_at ASC;`,
      [movieId, dateStr]
    );

    if (timestampsRes.rows.length === 0) {
      return res.json({ date: dateStr, items: [] });
    }

    const targets = timestampsRes.rows.map((row) => ({
      date: dateStr,
      targetTs: new Date(row.collected_at),
    }));

    const items = await getOrComputeMovieSnapshotsBatch(movieId, targets);

    res.json({ date: dateStr, items });
  } catch (err: any) {
    console.error("Error fetching intraday progression:", err);
    res.status(500).json({ error: err.message });
  }
});

// 3. Intraday Comparison: TODAY vs YESTERDAY vs SAME WEEKDAY LAST WEEK (6:00 AM Theatrical Cutoff)
apiRouter.get("/movies/:id/intraday-comparison", async (req, res) => {
  try {
    const movieId = parseInt(req.params.id, 10);
    if (isNaN(movieId)) return res.status(400).json({ error: "Invalid movie ID" });

    const todayStr = getOperationalDateStr();
    const targetDateStr = (req.query.date as string) || todayStr;

    let targetTimeStr = (req.query.time as string) || new Date().toLocaleTimeString("pt-PT", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "Europe/Lisbon",
    });

    if (targetTimeStr.length === 4) targetTimeStr = "0" + targetTimeStr;

    const yesterdayStr = getPreviousDateStr(targetDateStr, 1);
    const lastWeekStr = getPreviousDateStr(targetDateStr, 7);

    const targetTs = parseLisbonLocalToUTC(targetDateStr, targetTimeStr);
    const yesterdayTs = parseLisbonLocalToUTC(yesterdayStr, targetTimeStr);
    const lastWeekTs = parseLisbonLocalToUTC(lastWeekStr, targetTimeStr);

    const targets = [
      { date: targetDateStr, targetTs },
      { date: yesterdayStr, targetTs: yesterdayTs },
      { date: lastWeekStr, targetTs: lastWeekTs },
    ];

    const cacheKey = `movie:${movieId}:intraday-comparison:${targetDateStr}:${targetTimeStr}`;
    if (!shouldBypassCache(req)) {
      const cached = getCached<any>(cacheKey);
      if (cached) return res.json(cached);
    }

    const [todaySnap, yesterdaySnap, lastWeekSnap] = await getOrComputeMovieSnapshotsBatch(movieId, targets);

    const payload = setCached(cacheKey, {
      target_date: targetDateStr,
      target_time: targetTimeStr,
      today: todaySnap,
      yesterday: yesterdaySnap,
      last_week: lastWeekSnap,
    }, 60000);
    res.json(payload);
  } catch (err: any) {
    console.error("Error generating intraday comparison:", err);
    res.status(500).json({ error: err.message });
  }
});

// 4. Intraday Curves for Recharts (Hourly series across the Theatrical Operational Day: 08:00 to 05:59 next day)
apiRouter.get("/movies/:id/intraday-curves", async (req, res) => {
  try {
    const movieId = parseInt(req.params.id, 10);
    if (isNaN(movieId)) return res.status(400).json({ error: "Invalid movie ID" });

    const todayStr = getOperationalDateStr();
    const targetDateStr = (req.query.date as string) || todayStr;

    const yesterdayStr = getPreviousDateStr(targetDateStr, 1);
    const lastWeekStr = getPreviousDateStr(targetDateStr, 7);

    // Operational Day Timeline: 08:00 morning through 23:59 and late night 02:00, 05:59 (Next Day EOD Cutoff)
    const hours = [
      "08:00",
      "10:00",
      "12:00",
      "14:00",
      "16:00",
      "18:00",
      "20:00",
      "22:00",
      "23:59",
      "02:00",
      "05:59",
    ];

    // Build the full batch of 33 targets (11 hours * 3 dates)
    const targets: { date: string; targetTs: Date }[] = [];
    for (const h of hours) {
      targets.push({ date: targetDateStr, targetTs: parseLisbonLocalToUTC(targetDateStr, h) });
      targets.push({ date: yesterdayStr, targetTs: parseLisbonLocalToUTC(yesterdayStr, h) });
      targets.push({ date: lastWeekStr, targetTs: parseLisbonLocalToUTC(lastWeekStr, h) });
    }

    const cacheKey = `movie:${movieId}:intraday-curves:${targetDateStr}`;
    if (!shouldBypassCache(req)) {
      const cached = getCached<any>(cacheKey);
      if (cached) return res.json(cached);
    }

    const batchedResults = await getOrComputeMovieSnapshotsBatch(movieId, targets);

    const points = hours.map((h, i) => {
      const todaySnap = batchedResults[i * 3];
      const yesterdaySnap = batchedResults[i * 3 + 1];
      const lastWeekSnap = batchedResults[i * 3 + 2];

      return {
        time: h === "05:59" ? "05:59 (EOD)" : h === "02:00" ? "02:00 (+1d)" : h,
        today_revenue: todaySnap?.estimated_revenue || 0,
        today_admissions: todaySnap?.estimated_admissions || 0,
        today_occupancy: Math.round((todaySnap?.occupancy_proxy || 0) * 1000) / 10,
        today_velocity: Math.round((todaySnap?.sales_velocity || 0) * 10) / 10,
        today_shows: todaySnap?.showcount_total || 0,
        today_completed: todaySnap?.shows_completed || 0,

        yesterday_revenue: yesterdaySnap?.estimated_revenue || 0,
        yesterday_admissions: yesterdaySnap?.estimated_admissions || 0,
        yesterday_occupancy: Math.round((yesterdaySnap?.occupancy_proxy || 0) * 1000) / 10,
        yesterday_velocity: Math.round((yesterdaySnap?.sales_velocity || 0) * 10) / 10,
        yesterday_shows: yesterdaySnap?.showcount_total || 0,
        yesterday_completed: yesterdaySnap?.shows_completed || 0,

        last_week_revenue: lastWeekSnap?.estimated_revenue || 0,
        last_week_admissions: lastWeekSnap?.estimated_admissions || 0,
        last_week_occupancy: Math.round((lastWeekSnap?.occupancy_proxy || 0) * 1000) / 10,
        last_week_velocity: Math.round((lastWeekSnap?.sales_velocity || 0) * 10) / 10,
        last_week_shows: lastWeekSnap?.showcount_total || 0,
        last_week_completed: lastWeekSnap?.shows_completed || 0,
      };
    });

    const payload = setCached(cacheKey, {
      target_date: targetDateStr,
      yesterday_date: yesterdayStr,
      last_week_date: lastWeekStr,
      curve: points,
    }, 60000);
    res.json(payload);
  } catch (err: any) {
    console.error("Error generating intraday curves:", err);
    res.status(500).json({ error: err.message });
  }
});

// 4b. Intraday End-of-Day Revenue Forecast (Deterministic, weighted curve-based projection)
const handleIntradayForecast = async (req: any, res: any) => {
  try {
    const movieId = parseInt(req.params.id, 10);
    if (isNaN(movieId)) return res.status(400).json({ error: "Invalid movie ID" });

    const todayStr = getOperationalDateStr();
    const targetDateStr = (req.query.date as string) || (req.query.operationalDate as string) || todayStr;

    let targetTimeStr = (req.query.time as string) || (req.query.cutoff as string) || new Date().toLocaleTimeString("pt-PT", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "Europe/Lisbon",
    });

    if (targetTimeStr.length === 4) targetTimeStr = "0" + targetTimeStr;

    const forecastData = await computeMovieEODForecast(movieId, targetDateStr, targetTimeStr);
    res.json(forecastData);
  } catch (err: any) {
    console.error("Error computing intraday EOD forecast:", err);
    res.status(500).json({ error: err.message });
  }
};

apiRouter.get("/movies/:id/forecast", handleIntradayForecast);
apiRouter.get("/movies/:id/intraday-forecast", handleIntradayForecast);
apiRouter.get("/movies/:id/intraday/forecast", handleIntradayForecast);

// Backtest metrics & execution endpoints
apiRouter.get("/forecast/backtest-results", async (req, res) => {
  try {
    const movieId = req.query.movieId ? parseInt(req.query.movieId as string, 10) : undefined;
    const data = await getBacktestSummaryMetrics(movieId);
    res.json(data);
  } catch (err: any) {
    console.error("Error fetching backtest metrics:", err);
    res.status(500).json({ error: err.message });
  }
});

apiRouter.post("/forecast/run-backtests", async (req, res) => {
  try {
    const { movieIds, overwrite } = req.body || {};
    const results = await runHistoricalBacktests({ movieIds, overwrite });
    res.json({ success: true, results });
  } catch (err: any) {
    console.error("Error running backtests:", err);
    res.status(500).json({ error: err.message });
  }
});

// 5. Hourly Breakdown & Date Comparison (Hourly tickets sold & revenue across the theatrical day)
apiRouter.get("/movies/:id/hourly-breakdown", async (req, res) => {
  try {
    const movieId = parseInt(req.params.id, 10);
    if (isNaN(movieId)) return res.status(400).json({ error: "Invalid movie ID" });

    const todayStr = getOperationalDateStr();
    const dateStr = (req.query.date as string) || todayStr;
    const compareDateStr = (req.query.compare_date as string) || null;

    const standardHours = [
      { hour: 9, label: "09:00" },
      { hour: 10, label: "10:00" },
      { hour: 11, label: "11:00" },
      { hour: 12, label: "12:00" },
      { hour: 13, label: "13:00" },
      { hour: 14, label: "14:00" },
      { hour: 15, label: "15:00" },
      { hour: 16, label: "16:00" },
      { hour: 17, label: "17:00" },
      { hour: 18, label: "18:00" },
      { hour: 19, label: "19:00" },
      { hour: 20, label: "20:00" },
      { hour: 21, label: "21:00" },
      { hour: 22, label: "22:00" },
      { hour: 23, label: "23:00" },
      { hour: 0, label: "00:00 (+1d)" },
      { hour: 1, label: "01:00 (+1d)" },
    ];

    async function fetchHourlyDataForDate(d: string) {
      // 1. Fetch final snapshot total for this date (The single source of truth for the entire theatrical day)
      const finalSnapRes = await query(
        `WITH session_latest AS (
          SELECT DISTINCT ON (s.id)
            s.id as session_id,
            s.starts_at,
            s.format,
            ss.unavailable_seats,
            ss.sellable_seats,
            ss.collected_at,
            COALESCE(sb.blocked_count, 0)::int as structural_blocked_seats
          FROM sessions s
          JOIN seat_snapshots ss ON ss.session_id = s.id
          LEFT JOIN rooms r ON s.room_id = r.id
          LEFT JOIN LATERAL (
            SELECT COUNT(*)::int as blocked_count
            FROM room_structural_blocks rsb
            WHERE rsb.theater_room_uuid = r.external_id
              AND rsb.first_observed_at::date <= NULLIF(s.operational_date, '')::date
              AND (rsb.removed_at IS NULL OR rsb.removed_at::date > NULLIF(s.operational_date, '')::date)
          ) sb ON true
          WHERE s.movie_id = $1
            AND (s.operational_date = $2 OR TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD') = $2)
          ORDER BY s.id, ss.collected_at DESC
        ),
        ${getSessionPricesSqlCte()}
        SELECT 
          COUNT(*) as total_sessions,
          COALESCE(SUM(GREATEST(0, sl.unavailable_seats - sl.structural_blocked_seats)), 0)::int as total_admissions,
          COALESCE(SUM(GREATEST(0, sl.unavailable_seats - sl.structural_blocked_seats) * sp.resolved_unit_price), 0.0)::numeric as total_revenue
        FROM session_latest sl
        JOIN sessions s ON sl.session_id = s.id
        LEFT JOIN session_prices sp ON sl.session_id = sp.session_id;`,
        [movieId, d]
      );

      const finalAdmissions = parseInt(finalSnapRes.rows[0]?.total_admissions, 10) || 0;
      const finalRevenue = parseFloat(finalSnapRes.rows[0]?.total_revenue) || 0.0;
      const totalSessions = parseInt(finalSnapRes.rows[0]?.total_sessions, 10) || 0;

      // 2. Fetch baseline presales (seats unavailable at the first tracked sweep of the day)
      const baselineRes = await query(
        `WITH session_first AS (
          SELECT DISTINCT ON (s.id)
            s.id as session_id,
            s.starts_at,
            s.format,
            ss.unavailable_seats,
            ss.sellable_seats,
            ss.collected_at,
            COALESCE(sb.blocked_count, 0)::int as structural_blocked_seats
          FROM sessions s
          JOIN seat_snapshots ss ON ss.session_id = s.id
          LEFT JOIN rooms r ON s.room_id = r.id
          LEFT JOIN LATERAL (
            SELECT COUNT(*)::int as blocked_count
            FROM room_structural_blocks rsb
            WHERE rsb.theater_room_uuid = r.external_id
              AND rsb.first_observed_at::date <= NULLIF(s.operational_date, '')::date
              AND (rsb.removed_at IS NULL OR rsb.removed_at::date > NULLIF(s.operational_date, '')::date)
          ) sb ON true
          WHERE s.movie_id = $1
            AND (s.operational_date = $2 OR TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD') = $2)
          ORDER BY s.id, ss.collected_at ASC
        ),
        ${getSessionPricesSqlCte()}
        SELECT 
          COUNT(*) as total_sessions,
          COALESCE(SUM(GREATEST(0, sf.unavailable_seats - sf.structural_blocked_seats)), 0)::int as baseline_seats,
          COALESCE(SUM(GREATEST(0, sf.unavailable_seats - sf.structural_blocked_seats) * sp.resolved_unit_price), 0.0)::numeric as baseline_revenue
        FROM session_first sf
        JOIN sessions s ON sf.session_id = s.id
        LEFT JOIN session_prices sp ON sf.session_id = sp.session_id;`,
        [movieId, d]
      );

      const baselineSeats = parseInt(baselineRes.rows[0]?.baseline_seats, 10) || 0;
      const baselineRevenue = parseFloat(baselineRes.rows[0]?.baseline_revenue) || 0.0;

      // 3. Fetch hourly seat transitions with both NET and GROSS metrics
      const transRes = await query(
        `WITH ${getSessionPricesSqlCte()}
        SELECT 
          EXTRACT(HOUR FROM st.transition_timestamp AT TIME ZONE 'Europe/Lisbon')::int as lisbon_hour,
          COALESCE(SUM(st.newly_unavailable), 0)::int as gross_tickets,
          COALESCE(SUM(st.newly_unavailable * sp.resolved_unit_price), 0.0)::numeric as gross_revenue,
          COALESCE(SUM(st.newly_available), 0)::int as returns_tickets,
          COALESCE(SUM(st.newly_available * sp.resolved_unit_price), 0.0)::numeric as returns_revenue,
          COALESCE(SUM(st.newly_unavailable - st.newly_available), 0)::int as net_tickets,
          COALESCE(SUM((st.newly_unavailable - st.newly_available) * sp.resolved_unit_price), 0.0)::numeric as net_revenue
        FROM seat_transitions st
        JOIN sessions s ON st.session_id = s.id
        LEFT JOIN session_prices sp ON s.id = sp.session_id
        WHERE s.movie_id = $1 
          AND (
            st.transition_timestamp >= (($2::text || ' 06:00:00')::timestamp AT TIME ZONE 'Europe/Lisbon')
            AND st.transition_timestamp < ((($2::date + 1)::text || ' 06:00:00')::timestamp AT TIME ZONE 'Europe/Lisbon')
          )
        GROUP BY lisbon_hour;`,
        [movieId, d]
      );

      const transMap = new Map<number, {
        gross_tickets: number;
        gross_revenue: number;
        returns_tickets: number;
        returns_revenue: number;
        net_tickets: number;
        net_revenue: number;
      }>();

      let totalGrossTickets = 0;
      let totalGrossRev = 0;
      let totalReturnsTickets = 0;
      let totalReturnsRev = 0;
      let totalNetTickets = 0;
      let totalNetRev = 0;

      let peakHour: string | null = null;
      let peakTickets = 0;
      let peakRevenue = 0;

      for (const r of transRes.rows) {
        const grossT = parseInt(r.gross_tickets, 10) || 0;
        const grossR = parseFloat(r.gross_revenue) || 0;
        const retT = parseInt(r.returns_tickets, 10) || 0;
        const retR = parseFloat(r.returns_revenue) || 0;
        const netT = parseInt(r.net_tickets, 10) || 0;
        const netR = parseFloat(r.net_revenue) || 0;

        transMap.set(r.lisbon_hour, {
          gross_tickets: grossT,
          gross_revenue: grossR,
          returns_tickets: retT,
          returns_revenue: retR,
          net_tickets: netT,
          net_revenue: netR,
        });

        totalGrossTickets += grossT;
        totalGrossRev += grossR;
        totalReturnsTickets += retT;
        totalReturnsRev += retR;
        totalNetTickets += netT;
        totalNetRev += netR;

        if (netT > peakTickets) {
          peakTickets = netT;
          peakRevenue = netR;
          const matched = standardHours.find((h) => h.hour === r.lisbon_hour);
          peakHour = matched ? matched.label : `${r.lisbon_hour}:00`;
        }
      }

      const hourly: any[] = [];
      let cumTickets = 0;
      let cumRev = 0;

      // 1. Add "Pre-Sales / Opening Baseline" bucket at start of theatrical day (before 09:00)
      cumTickets += baselineSeats;
      cumRev += baselineRevenue;

      hourly.push({
        hour: "Pre-Sales (Baseline)",
        raw_hour: 8,
        is_baseline: true,
        tickets_sold: baselineSeats,
        estimated_revenue: Math.round(baselineRevenue * 100) / 100,
        gross_tickets_sold: baselineSeats,
        gross_revenue: Math.round(baselineRevenue * 100) / 100,
        returns_tickets: 0,
        returns_revenue: 0,
        cumulative_tickets: cumTickets,
        cumulative_revenue: Math.round(cumRev * 100) / 100,
      });

      // 2. Add each standard hour using NET flow (newly_unavailable - newly_available)
      let rawHourlySumTickets = 0;
      let rawHourlySumRev = 0;
      for (const h of standardHours) {
        const data = transMap.get(h.hour);
        if (data) {
          rawHourlySumTickets += data.net_tickets;
          rawHourlySumRev += data.net_revenue;
        }
      }

      // Calculate residual discrepancy
      const residualTickets = finalAdmissions - (baselineSeats + rawHourlySumTickets);
      const residualRev = Math.round((finalRevenue - (baselineRevenue + rawHourlySumRev)) * 100) / 100;

      // Identify active hours with observed transitions
      const activeHourIndices: number[] = [];
      for (let i = 0; i < standardHours.length; i++) {
        const data = transMap.get(standardHours[i].hour);
        if (data && (data.net_tickets !== 0 || data.net_revenue !== 0)) {
          activeHourIndices.push(i);
        }
      }

      let allocatedResidualRev = 0;
      let allocatedResidualTickets = 0;

      for (let i = 0; i < standardHours.length; i++) {
        const h = standardHours[i];
        const data = transMap.get(h.hour) || {
          gross_tickets: 0,
          gross_revenue: 0,
          returns_tickets: 0,
          returns_revenue: 0,
          net_tickets: 0,
          net_revenue: 0,
        };

        let itemResidualRev = 0;
        let itemResidualTickets = 0;

        // Distribute residual proportionally across active hours rather than dumping into midnight
        if (activeHourIndices.includes(i) && rawHourlySumRev > 0) {
          const isLastActive = i === activeHourIndices[activeHourIndices.length - 1];
          if (isLastActive) {
            itemResidualRev = Math.round((residualRev - allocatedResidualRev) * 100) / 100;
            itemResidualTickets = residualTickets - allocatedResidualTickets;
          } else {
            const share = data.net_revenue / rawHourlySumRev;
            itemResidualRev = Math.round(residualRev * share * 100) / 100;
            allocatedResidualRev += itemResidualRev;

            const tShare = rawHourlySumTickets > 0 ? data.net_tickets / rawHourlySumTickets : 0;
            itemResidualTickets = Math.round(residualTickets * tShare);
            allocatedResidualTickets += itemResidualTickets;
          }
        }

        const itemNetTickets = data.net_tickets + itemResidualTickets;
        const itemNetRev = Math.round((data.net_revenue + itemResidualRev) * 100) / 100;
        const itemGrossTickets = data.gross_tickets + Math.max(0, itemResidualTickets);
        const itemGrossRev = Math.round((data.gross_revenue + Math.max(0, itemResidualRev)) * 100) / 100;

        cumTickets += itemNetTickets;
        cumRev += itemNetRev;

        hourly.push({
          hour: h.label,
          raw_hour: h.hour,
          tickets_sold: itemNetTickets,
          estimated_revenue: itemNetRev,
          gross_tickets_sold: itemGrossTickets,
          gross_revenue: itemGrossRev,
          returns_tickets: data.returns_tickets,
          returns_revenue: Math.round(data.returns_revenue * 100) / 100,
          cumulative_tickets: cumTickets,
          cumulative_revenue: Math.round(cumRev * 100) / 100,
        });
      }

      const walkupTickets = Math.max(0, finalAdmissions - baselineSeats);
      const walkupRevenue = Math.max(0, Math.round((finalRevenue - baselineRevenue) * 100) / 100);
      const baselinePct = finalAdmissions > 0 ? Math.round((baselineSeats / finalAdmissions) * 1000) / 10 : 0;
      const walkupPct = finalAdmissions > 0 ? Math.round((walkupTickets / finalAdmissions) * 1000) / 10 : 0;

      return {
        has_data: totalSessions > 0 || finalAdmissions > 0 || totalGrossTickets > 0,
        summary: {
          total_tickets: finalAdmissions,
          total_revenue: Math.round(finalRevenue * 100) / 100,
          baseline_tickets: baselineSeats,
          baseline_revenue: Math.round(baselineRevenue * 100) / 100,
          baseline_pct: baselinePct,
          walkup_tickets: walkupTickets,
          walkup_revenue: walkupRevenue,
          walkup_pct: walkupPct,
          gross_tickets: totalGrossTickets,
          gross_revenue: Math.round(totalGrossRev * 100) / 100,
          returns_tickets: totalReturnsTickets,
          returns_revenue: Math.round(totalReturnsRev * 100) / 100,
          peak_hour: peakHour,
          peak_tickets: peakTickets,
          peak_revenue: Math.round(peakRevenue * 100) / 100,
          avg_hourly_tickets: walkupTickets > 0 ? Math.round((walkupTickets / standardHours.length) * 10) / 10 : 0,
        },
        hourly,
      };
    }

    const primaryData = await fetchHourlyDataForDate(dateStr);
    let compareData: Awaited<ReturnType<typeof fetchHourlyDataForDate>> | null = null;

    if (compareDateStr && compareDateStr !== dateStr) {
      compareData = await fetchHourlyDataForDate(compareDateStr);
    }

    // Build a map of compareData hourly items by hour name for robust matching
    const compareMap = new Map<string, any>();
    if (compareData) {
      for (const cItem of compareData.hourly) {
        compareMap.set(cItem.hour, cItem);
      }
    }

    const combinedHourly = primaryData.hourly.map((item) => {
      const compItem = compareMap.get(item.hour);
      return {
        ...item,
        ...(compItem
          ? {
              compare_tickets_sold: compItem.tickets_sold,
              compare_estimated_revenue: compItem.estimated_revenue,
              compare_gross_tickets_sold: compItem.gross_tickets_sold,
              compare_gross_revenue: compItem.gross_revenue,
              compare_cumulative_tickets: compItem.cumulative_tickets,
              compare_cumulative_revenue: compItem.cumulative_revenue,
              delta_tickets: item.tickets_sold - compItem.tickets_sold,
              delta_revenue: Math.round((item.estimated_revenue - compItem.estimated_revenue) * 100) / 100,
              delta_cumulative_tickets: item.cumulative_tickets - compItem.cumulative_tickets,
              delta_cumulative_revenue: Math.round((item.cumulative_revenue - compItem.cumulative_revenue) * 100) / 100,
            }
          : {}),
      };
    });

    res.json({
      movie_id: movieId,
      date: dateStr,
      compare_date: compareDateStr,
      has_data: primaryData.has_data,
      compare_has_data: compareData ? compareData.has_data : undefined,
      summary: primaryData.summary,
      compare_summary: compareData ? compareData.summary : null,
      hourly: combinedHourly,
    });
  } catch (err: any) {
    console.error("Error generating hourly breakdown:", err);
    res.status(500).json({ error: err.message });
  }
});


// GET /api/boxoffice/today (and /api/boxoffice/live)
apiRouter.get(["/boxoffice/today", "/boxoffice/live"], async (req, res) => {
  const requestStartedAt = Date.now();
  let stageStartedAt = requestStartedAt;
  const stageTimes: Record<string, number> = {};
  const markStage = (name: string) => {
    stageTimes[name] = Date.now() - stageStartedAt;
    stageStartedAt = Date.now();
  };
  try {
    const currentOperationalDate = getOperationalDateStr();
    const dateParam = typeof req.query.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
      ? req.query.date
      : null;
    const todayStr = dateParam || currentOperationalDate;
    const isViewingToday = (todayStr === currentOperationalDate);
    const cacheKey = `boxoffice:today:${todayStr}`;
    if (!shouldBypassCache(req)) {
      const cached = getCached<any>(cacheKey);
      if (cached) return res.json(cached);
    }
    const yesterdayStr = getPreviousDateStr(todayStr, 1);
    const tomorrowStr = getNextDateStr(todayStr, 1);

    const now = new Date();
    const currentLisbonTime = now.toLocaleTimeString("pt-PT", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "Europe/Lisbon",
    });

    // Target timestamp yesterday: at the exact same point in time if today, or end of previous day if historical
    let yesterdayTargetTs: Date;
    if (isViewingToday) {
      yesterdayTargetTs = new Date(now.getTime() - 24 * 3600 * 1000);
    } else {
      yesterdayTargetTs = parseLisbonLocalToUTC(yesterdayStr, "05:59");
    }

    // Standard open cinema hours 09:00 - 02:00 window (09:00 to 01:00 (+1d))
    const standardOperatingHours = [
      { hour: 9, label: "09:00" },
      { hour: 10, label: "10:00" },
      { hour: 11, label: "11:00" },
      { hour: 12, label: "12:00" },
      { hour: 13, label: "13:00" },
      { hour: 14, label: "14:00" },
      { hour: 15, label: "15:00" },
      { hour: 16, label: "16:00" },
      { hour: 17, label: "17:00" },
      { hour: 18, label: "18:00" },
      { hour: 19, label: "19:00" },
      { hour: 20, label: "20:00" },
      { hour: 21, label: "21:00" },
      { hour: 22, label: "22:00" },
      { hour: 23, label: "23:00" },
      { hour: 0, label: "00:00 (+1d)" },
      { hour: 1, label: "01:00 (+1d)" },
    ];

    // 1. Query today's active sessions with LATERAL for better performance
    const sessionsRes = await query(`
      WITH relevant_sessions AS (
        SELECT s.id, s.movie_id, s.cinema_id, s.format, s.starts_at, s.operational_date, s.room_id
        FROM sessions s
        WHERE (s.operational_date = $1 OR TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD') = $1)
      ),
      session_latest AS (
        SELECT
          rs.id as session_id,
          rs.movie_id,
          rs.cinema_id,
          rs.format,
          rs.starts_at,
          ss.collected_at,
          ss.sellable_seats,
          ss.available_seats,
          ss.unavailable_seats,
          COALESCE(sb.blocked_count, 0)::int as structural_blocked_seats
        FROM relevant_sessions rs
        JOIN LATERAL (
          SELECT collected_at, sellable_seats, available_seats, unavailable_seats
          FROM seat_snapshots
          WHERE session_id = rs.id
          ORDER BY collected_at DESC
          LIMIT 1
        ) ss ON true
        LEFT JOIN rooms r ON rs.room_id = r.id
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int as blocked_count
          FROM room_structural_blocks rsb
          WHERE rsb.theater_room_uuid = r.external_id
            AND rsb.first_observed_at::date <= NULLIF(rs.operational_date, '')::date
            AND (rsb.removed_at IS NULL OR rsb.removed_at::date > NULLIF(rs.operational_date, '')::date)
        ) sb ON true
      ),
      ${getSessionPricesSqlCte()}
      SELECT
        sl.movie_id,
        m.title,
        m.poster_url,
        m.release_date,
        COUNT(DISTINCT sl.session_id)::int as sessions_today,
        COUNT(DISTINCT sl.cinema_id)::int as cinemas_active_today,
        COUNT(DISTINCT CASE WHEN sl.starts_at + INTERVAL '2 hours' <= NOW() THEN sl.session_id END)::int as shows_completed,
        COUNT(DISTINCT CASE WHEN sl.starts_at <= NOW() THEN sl.session_id END)::int as shows_started,
        COALESCE(SUM(sl.sellable_seats), 0)::int as total_sellable,
        COALESCE(SUM(sl.available_seats), 0)::int as total_available,
        COALESCE(SUM(sl.structural_blocked_seats), 0)::int as structural_blocks_excluded,
        COALESCE(SUM(GREATEST(0, sl.unavailable_seats - sl.structural_blocked_seats)), 0)::int as admissions_today,
        COALESCE(SUM(GREATEST(0, sl.unavailable_seats - sl.structural_blocked_seats) * sp.resolved_unit_price), 0.0)::numeric as revenue_today,
        MAX(sl.collected_at) as latest_snapshot_timestamp,
        ROUND(AVG(sp.resolved_unit_price)::numeric, 2) as avg_unit_price
      FROM session_latest sl
      JOIN movies m ON sl.movie_id = m.id
      LEFT JOIN session_prices sp ON sl.session_id = sp.session_id
      GROUP BY sl.movie_id, m.title, m.poster_url, m.release_date
      HAVING COUNT(DISTINCT sl.session_id) > 0 OR SUM(GREATEST(0, sl.unavailable_seats - sl.structural_blocked_seats)) > 0
      ORDER BY revenue_today DESC;
    `, [todayStr]);
    markStage("todaySessions");

    const activeRows = sessionsRes.rows;
    if (activeRows.length === 0) {
      return res.json({
        summary: {
          operational_date: todayStr,
          current_operational_date: currentOperationalDate,
          is_today: isViewingToday,
          is_live: isViewingToday,
          previous_date: yesterdayStr,
          next_date: tomorrowStr,
          current_lisbon_time: currentLisbonTime,
          total_revenue_today: 0,
          total_admissions_today: 0,
          total_cinemas_active: 0,
          total_sessions_today: 0,
          total_shows_completed: 0,
          overall_occupancy_pct: 0,
          total_structural_blocks: 0,
          avg_ticket_price: 0,
          vs_yesterday_revenue_pct: null,
          vs_yesterday_admissions_pct: null,
          top_movie: null,
        },
        movies: [],
        hourly_timeline: [],
        operating_hours_window: { start: "09:00", end: "02:00" },
      });
    }

    const movieIds = activeRows.map((r) => Number(r.movie_id));

    // 2. Query sales velocity from movie_performance_snapshots
    const mpsVelocityRes = await query(`
      SELECT DISTINCT ON (movie_id)
        movie_id, sales_velocity, snapshot_timestamp
      FROM movie_performance_snapshots
      WHERE operational_date = $1 AND movie_id = ANY($2::int[])
      ORDER BY movie_id, snapshot_timestamp DESC;
    `, [todayStr, movieIds]);
    const velocityMap = new Map<number, number>();
    for (const r of mpsVelocityRes.rows) {
      velocityMap.set(Number(r.movie_id), parseFloat(r.sales_velocity) || 0);
    }
    markStage("velocity");

    // 3. Yesterday snapshots comparison: one cache lookup for all movies, then fallback only for misses
    const yesterdayCacheRes = await query(
      `WITH requested_movies AS (SELECT unnest($1::int[]) AS movie_id)
       SELECT rm.movie_id, mps.snapshot_timestamp, mps.estimated_revenue, mps.estimated_admissions
       FROM requested_movies rm
       LEFT JOIN LATERAL (
         SELECT snapshot_timestamp, estimated_revenue, estimated_admissions
         FROM movie_performance_snapshots
         WHERE movie_id = rm.movie_id
           AND operational_date = $2
           AND snapshot_timestamp >= $3::timestamptz - INTERVAL '45 minutes'
           AND snapshot_timestamp <= $3::timestamptz
         ORDER BY snapshot_timestamp DESC
         LIMIT 1
       ) mps ON true;`,
      [movieIds, yesterdayStr, yesterdayTargetTs.toISOString()]
    );
    const yesterdayMap = new Map<number, any>();
    for (const row of yesterdayCacheRes.rows) {
      if (row.snapshot_timestamp) {
        yesterdayMap.set(Number(row.movie_id), {
          estimated_revenue: Number(row.estimated_revenue),
          estimated_admissions: Number(row.estimated_admissions),
        });
      }
    }
    const missingYesterdayIds = movieIds.filter((id) => !yesterdayMap.has(id));
    if (missingYesterdayIds.length > 0) {
      // Do not run the expensive per-movie fallback here: it can keep this endpoint busy for minutes.
      // Comparisons appear as unavailable until the collector has generated the relevant snapshot.
      console.log(`[Today] Yesterday comparison unavailable for ${missingYesterdayIds.length} movie(s); skipping fallback aggregation.`);
    }
    markStage("yesterdayComparison");

    // 4. Calculate hourly sales from seat_snapshots (unavailable_seats deltas per hour)
    // This works even when seat_transitions are zero (no per-seat changes detected)
    const hourlySalesRes = await query(`
      WITH hourly_occupancy AS (
        SELECT
          s.movie_id,
          EXTRACT(HOUR FROM ss.collected_at AT TIME ZONE 'Europe/Lisbon')::int as lisbon_hour,
          DATE_TRUNC('hour', ss.collected_at AT TIME ZONE 'Europe/Lisbon') as hour_bucket,
          SUM(ss.unavailable_seats) as total_unavailable
        FROM seat_snapshots ss
        JOIN sessions s ON ss.session_id = s.id
        WHERE s.movie_id = ANY($1::int[])
          AND ss.collected_at >= (($2::text || ' 06:00:00')::timestamp AT TIME ZONE 'Europe/Lisbon')
          AND ss.collected_at < ((($2::date + 1)::text || ' 06:00:00')::timestamp AT TIME ZONE 'Europe/Lisbon')
        GROUP BY s.movie_id, lisbon_hour, hour_bucket
      ),
      with_lag AS (
        SELECT
          movie_id,
          lisbon_hour,
          total_unavailable,
          LAG(total_unavailable) OVER (PARTITION BY movie_id ORDER BY hour_bucket) as prev_unavailable
        FROM hourly_occupancy
      )
      SELECT
        movie_id,
        lisbon_hour,
        GREATEST(0, total_unavailable - COALESCE(prev_unavailable, 0))::int as tickets_sold
      FROM with_lag
      WHERE total_unavailable > COALESCE(prev_unavailable, 0);
    `, [movieIds, todayStr]);
    markStage("hourlyTransitions");

    console.log(`[Today] Hourly sales from snapshots: ${hourlySalesRes.rows.length} rows`);
    if (hourlySalesRes.rows.length > 0) {
      console.log(`[Today] Sample:`, hourlySalesRes.rows[0]);
    }

    // Map: hour -> { tickets, revenue, byMovie: Map<movieId, { tickets, revenue }> }
    const hourMap = new Map<number, { tickets: number; revenue: number; byMovie: Map<number, { tickets: number; revenue: number }> }>();
    for (const h of standardOperatingHours) {
      hourMap.set(h.hour, { tickets: 0, revenue: 0, byMovie: new Map() });
    }

    for (const row of hourlySalesRes.rows) {
      const h = Number(row.lisbon_hour);
      const mId = Number(row.movie_id);
      const tickets = Math.max(0, Number(row.tickets_sold) || 0);
      // Estimate revenue with average ticket price
      const avgPrice = 8.75;
      const revenue = Math.round(tickets * avgPrice * 100) / 100;

      if (hourMap.has(h)) {
        const entry = hourMap.get(h)!;
        entry.tickets += tickets;
        entry.revenue = Math.round((entry.revenue + revenue) * 100) / 100;
        entry.byMovie.set(mId, { tickets, revenue });
      }
    }

    // Build timeline for 09:00 - 02:00
    let cumTickets = 0;
    let cumRevenue = 0;
    const hourlyTimeline = standardOperatingHours.map((h) => {
      const data = hourMap.get(h.hour) || { tickets: 0, revenue: 0 };
      cumTickets += data.tickets;
      cumRevenue = Math.round((cumRevenue + data.revenue) * 100) / 100;
      return {
        hour: h.label,
        raw_hour: h.hour,
        tickets: data.tickets,
        revenue: data.revenue,
        cumulative_tickets: cumTickets,
        cumulative_revenue: cumRevenue,
        is_open_hours: true,
      };
    });

    // 5. Build Movie Items
    let totalRevenue = 0;
    let totalAdmissions = 0;
    let totalSessions = 0;
    let totalShowsCompleted = 0;
    let totalSellableCapacity = 0;
    let totalStructuralBlocks = 0;
    let totalYesterdayRevenue = 0;
    let totalYesterdayAdmissions = 0;
    let hasYesterdayData = false;

    const movies = activeRows.map((r) => {
      const movieId = Number(r.movie_id);
      const rev = Math.round((parseFloat(r.revenue_today) || 0) * 100) / 100;
      const adm = parseInt(r.admissions_today, 10) || 0;
      const sessionsCount = parseInt(r.sessions_today, 10) || 0;
      const cinemasCount = parseInt(r.cinemas_active_today, 10) || 0;
      const showsCompleted = parseInt(r.shows_completed, 10) || 0;
      const showsStarted = parseInt(r.shows_started, 10) || 0;
      const sellable = parseInt(r.total_sellable, 10) || 0;
      const structBlocks = parseInt(r.structural_blocks_excluded, 10) || 0;
      const avgPrice = adm > 0 ? Math.round((rev / adm) * 100) / 100 : (parseFloat(r.avg_unit_price) || 0);

      // Effective occupancy post-structural blocks
      const effectiveSellable = Math.max(1, sellable - structBlocks);
      const occupancyPct = effectiveSellable > 0 ? Math.round((adm / effectiveSellable) * 1000) / 10 : 0;

      // Sales velocity
      const velocity = Math.round((velocityMap.get(movieId) || 0) * 10) / 10;

      // Yesterday comparison
      const yestSnap = yesterdayMap.get(movieId);
      let vsYesterdayPct: number | null = null;
      let yestRev: number | null = null;
      let yestAdm: number | null = null;
      if (yestSnap && yestSnap.estimated_revenue !== undefined) {
        yestRev = Math.round(Number(yestSnap.estimated_revenue) * 100) / 100;
        yestAdm = Number(yestSnap.estimated_admissions) || 0;
        if (yestRev > 0) {
          vsYesterdayPct = Math.round(((rev - yestRev) / yestRev) * 1000) / 10;
          totalYesterdayRevenue += yestRev;
          totalYesterdayAdmissions += yestAdm;
          hasYesterdayData = true;
        }
      }

      // As of HH:MM
      const asOfDate = r.latest_snapshot_timestamp ? new Date(r.latest_snapshot_timestamp) : now;
      const asOfTime = asOfDate.toLocaleTimeString("pt-PT", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
        timeZone: "Europe/Lisbon",
      });

      totalRevenue += rev;
      totalAdmissions += adm;
      totalSessions += sessionsCount;
      totalShowsCompleted += showsCompleted;
      totalSellableCapacity += effectiveSellable;
      totalStructuralBlocks += structBlocks;

      // Movie's own hourly buckets for open hours
      const movieHourlyBuckets = standardOperatingHours.map((h) => {
        const entry = hourMap.get(h.hour)?.byMovie.get(movieId) || { tickets: 0, revenue: 0 };
        return {
          hour: h.label,
          raw_hour: h.hour,
          tickets: entry.tickets,
          revenue: entry.revenue,
          cumulative_tickets: 0,
          cumulative_revenue: 0,
          is_open_hours: true,
        };
      });

      return {
        movie_id: movieId,
        title: r.title,
        poster_url: r.poster_url,
        release_date: r.release_date,
        revenue_today: rev,
        admissions_today: adm,
        cinemas_active_today: cinemasCount,
        sessions_today: sessionsCount,
        shows_completed: showsCompleted,
        shows_started: showsStarted,
        avg_ticket_price: avgPrice,
        occupancy_pct: occupancyPct,
        structural_blocks_excluded: structBlocks,
        sales_velocity: velocity,
        vs_yesterday_pct: vsYesterdayPct,
        yesterday_revenue: yestRev,
        yesterday_admissions: yestAdm,
        as_of_time: asOfTime,
        as_of_timestamp: asOfDate.toISOString(),
        hourly_buckets: movieHourlyBuckets,
      };
    });

    // Sort by today's revenue descending by default (leaderboard style)
    movies.sort((a, b) => b.revenue_today - a.revenue_today);

    // Summary calculation
    const overallOccupancyPct = totalSellableCapacity > 0 ? Math.round((totalAdmissions / totalSellableCapacity) * 1000) / 10 : 0;
    const overallAvgTicket = totalAdmissions > 0 ? Math.round((totalRevenue / totalAdmissions) * 100) / 100 : 0;

    let vsYesterdayTotalRevPct: number | null = null;
    let vsYesterdayTotalAdmPct: number | null = null;
    if (hasYesterdayData && totalYesterdayRevenue > 0) {
      vsYesterdayTotalRevPct = Math.round(((totalRevenue - totalYesterdayRevenue) / totalYesterdayRevenue) * 1000) / 10;
    }
    if (hasYesterdayData && totalYesterdayAdmissions > 0) {
      vsYesterdayTotalAdmPct = Math.round(((totalAdmissions - totalYesterdayAdmissions) / totalYesterdayAdmissions) * 1000) / 10;
    }

    // Top movie (#1 Box Office Leader)
    const topM = movies.length > 0 ? {
      movie_id: movies[0].movie_id,
      title: movies[0].title,
      revenue: movies[0].revenue_today,
      admissions: movies[0].admissions_today,
      share_of_box_office: totalRevenue > 0 ? Math.round((movies[0].revenue_today / totalRevenue) * 1000) / 10 : 0,
    } : null;

    // Distinct total cinemas active today
    const totalCinemasRes = await query(`
      SELECT COUNT(DISTINCT s.cinema_id)::int as total_cinemas
      FROM sessions s
      WHERE (s.operational_date = $1 OR TO_CHAR((s.starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD') = $1);
    `, [todayStr]);
    const totalCinemasCount = parseInt(totalCinemasRes.rows[0]?.total_cinemas, 10) || 0;
    markStage("responseBuild");
    console.log(`[Today timings] total=${Date.now() - requestStartedAt}ms ${JSON.stringify(stageTimes)}`);

    const payload = setCached(cacheKey, {
      summary: {
        operational_date: todayStr,
        current_operational_date: currentOperationalDate,
        is_today: isViewingToday,
        is_live: isViewingToday,
        previous_date: yesterdayStr,
        next_date: tomorrowStr,
        current_lisbon_time: currentLisbonTime,
        total_revenue_today: Math.round(totalRevenue * 100) / 100,
        total_admissions_today: totalAdmissions,
        total_cinemas_active: totalCinemasCount,
        total_sessions_today: totalSessions,
        total_shows_completed: totalShowsCompleted,
        overall_occupancy_pct: overallOccupancyPct,
        total_structural_blocks: totalStructuralBlocks,
        avg_ticket_price: overallAvgTicket,
        vs_yesterday_revenue_pct: vsYesterdayTotalRevPct,
        vs_yesterday_admissions_pct: vsYesterdayTotalAdmPct,
        top_movie: topM,
      },
      movies,
      hourly_timeline: hourlyTimeline,
      operating_hours_window: {
        start: "09:00",
        end: "02:00",
      },
    }, 30000);
    return res.json(payload);
  } catch (err: any) {
    console.error("Error generating today box office:", err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/boxoffice/daily-history
apiRouter.get("/boxoffice/daily-history", async (req, res) => {
  try {
    const todayStr = getOperationalDateStr();

    // 1. Get all movies that have tracking_enabled = true OR have performance snapshots / sessions for dates <= todayStr
    const moviesRes = await query(`
      SELECT DISTINCT m.id, m.title, m.poster_url, m.release_date, m.tracking_enabled
      FROM movies m
      WHERE m.merged_into_movie_id IS NULL
        AND (
          m.tracking_enabled = true 
          OR m.id IN (SELECT DISTINCT movie_id FROM movie_performance_snapshots WHERE operational_date <= $1)
          OR m.id IN (SELECT DISTINCT movie_id FROM sessions WHERE COALESCE(NULLIF(operational_date, ''), TO_CHAR((starts_at AT TIME ZONE 'Europe/Lisbon') - INTERVAL '6 hours', 'YYYY-MM-DD')) <= $1)
        )
      ORDER BY m.tracking_enabled DESC, m.id ASC;
    `, [todayStr]);
    const movies = moviesRes.rows;

    // 2. Fetch latest snapshot per (movie_id, operational_date) from movie_performance_snapshots for dates <= todayStr
    const snapsRes = await query(`
      WITH latest_snaps AS (
        SELECT DISTINCT ON (movie_id, operational_date)
          id,
          movie_id,
          operational_date,
          snapshot_timestamp,
          showcount_total,
          shows_started,
          shows_completed,
          sellable_capacity,
          available_seats,
          unavailable_seats,
          occupancy_proxy,
          estimated_admissions,
          estimated_revenue,
          sales_velocity
        FROM movie_performance_snapshots
        WHERE operational_date <= $1
        ORDER BY movie_id, operational_date, snapshot_timestamp DESC
      )
      SELECT ls.*
      FROM latest_snaps ls;
    `, [todayStr]);

    // 3. Group snapshots by operational_date (strictly <= todayStr)
    const dateMap = new Map<string, Record<number, any>>();

    for (const snap of snapsRes.rows) {
      const opDate = snap.operational_date;
      if (!opDate || opDate > todayStr) continue;
      if (!dateMap.has(opDate)) {
        dateMap.set(opDate, {});
      }
      const rev = parseFloat(snap.estimated_revenue) || 0;
      const adm = parseInt(snap.estimated_admissions, 10) || 0;
      const cap = parseInt(snap.sellable_capacity, 10) || 0;
      const occ = parseFloat(snap.occupancy_proxy) || 0;
      const shows = parseInt(snap.showcount_total, 10) || 0;

      dateMap.get(opDate)![snap.movie_id] = {
        movie_id: snap.movie_id,
        revenue: rev,
        admissions: adm,
        capacity: cap,
        occupancy: occ,
        shows: shows,
        snapshot_timestamp: snap.snapshot_timestamp,
        is_live: opDate === todayStr,
      };
    }

    // 4. Ensure today's operational date is present in dateMap even if no snapshots exist yet
    if (!dateMap.has(todayStr)) {
      dateMap.set(todayStr, {});
    }

    // 5. For today's date, compute live stats if snapshot is missing
    for (const movie of movies) {
      const todayData = dateMap.get(todayStr)?.[movie.id];
      if (!todayData) {
        const liveSnap = await getOrComputeMovieSnapshotAtTime(movie.id, todayStr, new Date());
        if (liveSnap && (liveSnap.showcount_total > 0 || liveSnap.estimated_revenue > 0)) {
          if (!dateMap.has(todayStr)) dateMap.set(todayStr, {});
          dateMap.get(todayStr)![movie.id] = {
            movie_id: movie.id,
            revenue: liveSnap.estimated_revenue,
            admissions: liveSnap.estimated_admissions,
            capacity: liveSnap.sellable_capacity,
            occupancy: liveSnap.occupancy_proxy,
            shows: liveSnap.showcount_total,
            snapshot_timestamp: liveSnap.timestamp || new Date().toISOString(),
            is_live: true,
          };
        }
      }
    }

    // 6. Build operational dates list sorted DESC (strictly <= todayStr)
    const sortedDates = Array.from(dateMap.keys())
      .filter((d) => d <= todayStr)
      .sort((a, b) => b.localeCompare(a));

    const rows = sortedDates.map((opDate) => {
      const movieEntries = dateMap.get(opDate) || {};
      let dailyTotalRev = 0;
      let dailyTotalAdm = 0;

      for (const movieIdStr in movieEntries) {
        const entry = movieEntries[movieIdStr];
        dailyTotalRev += entry.revenue || 0;
        dailyTotalAdm += entry.admissions || 0;
      }

      return {
        operational_date: opDate,
        is_today: opDate === todayStr,
        total_revenue: Math.round(dailyTotalRev * 100) / 100,
        total_admissions: dailyTotalAdm,
        movie_data: movieEntries,
      };
    });

    // 7. Calculate overall movie totals
    const totalsPerMovie: Record<number, { total_revenue: number; total_admissions: number; days_tracked: number }> = {};
    let grandTotalRevenue = 0;
    let grandTotalAdmissions = 0;

    for (const movie of movies) {
      totalsPerMovie[movie.id] = { total_revenue: 0, total_admissions: 0, days_tracked: 0 };
    }

    for (const row of rows) {
      for (const movie of movies) {
        const mData = row.movie_data[movie.id];
        if (mData && (mData.revenue > 0 || mData.shows > 0)) {
          totalsPerMovie[movie.id].total_revenue += mData.revenue || 0;
          totalsPerMovie[movie.id].total_admissions += mData.admissions || 0;
          totalsPerMovie[movie.id].days_tracked += 1;

          grandTotalRevenue += mData.revenue || 0;
          grandTotalAdmissions += mData.admissions || 0;
        }
      }
    }

    for (const id in totalsPerMovie) {
      totalsPerMovie[id].total_revenue = Math.round(totalsPerMovie[id].total_revenue * 100) / 100;
    }

    res.json({
      movies,
      rows,
      summary: {
        totals_per_movie: totalsPerMovie,
        grand_total_revenue: Math.round(grandTotalRevenue * 100) / 100,
        grand_total_admissions: grandTotalAdmissions,
      },
    });
  } catch (err: any) {
    console.error("Error fetching daily box office history:", err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/movies/:id/daily-breakdown
apiRouter.get("/movies/:id/daily-breakdown", async (req, res) => {
  try {
    const movieId = parseInt(req.params.id, 10);
    if (isNaN(movieId)) {
      return res.status(400).json({ error: "Invalid movie ID" });
    }

    const data = await getMovieDailyBreakdown(movieId);
    if (!data) {
      return res.status(404).json({ error: "Movie not found" });
    }

    res.json(data);
  } catch (err: any) {
    console.error(`Error fetching daily breakdown for movie ${req.params.id}:`, err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/movies/:id/presale-curve - Returns opening day cumulative presale curve (T-14, ... T-0)
apiRouter.get("/movies/:id/presale-curve", async (req, res) => {
  try {
    const movieId = parseInt(req.params.id, 10);
    if (isNaN(movieId)) {
      return res.status(400).json({ error: "Invalid movie ID" });
    }

    const cacheKey = `presale-curve:${movieId}`;
    if (!shouldBypassCache(req)) {
      const cached = getCached<any>(cacheKey);
      if (cached) return res.json(cached);
    }

    const data = await getMoviePresaleCurve(movieId);
    if (!data) {
      return res.status(404).json({ error: "Movie not found" });
    }

    const payload = setCached(cacheKey, data, 60000);
    res.json(payload);
  } catch (err: any) {
    console.error(`Error fetching presale curve for movie ${req.params.id}:`, err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/boxoffice/weekends
apiRouter.get("/boxoffice/weekends", async (req, res) => {
  try {
    const data = await getWeekendBoxOffice();
    res.json(data);
  } catch (err: any) {
    console.error("Error fetching weekend box office:", err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/boxoffice/weeks
apiRouter.get("/boxoffice/weeks", async (req, res) => {
  try {
    const data = await getWeeklyBoxOffice();
    res.json(data);
  } catch (err: any) {
    console.error("Error fetching weekly box office:", err);
    res.status(500).json({ error: err.message });
  }
});

// Configure scheduler interval or toggle
apiRouter.post("/collector/config", (req, res) => {
  const { interval_minutes, is_running } = req.body;

  if (typeof interval_minutes === "number" && interval_minutes >= 1) {
    scheduler.setIntervalMinutes(interval_minutes);
  }

  if (typeof is_running === "boolean") {
    if (is_running) {
      scheduler.start(scheduler.getStatus().intervalMinutes);
    } else {
      scheduler.stop();
    }
  }

  res.json({ success: true, scheduler: scheduler.getStatus() });
});

// Helper to run python script and parse stdout JSON
async function runPythonScriptJson(script: string, args: string[] = []): Promise<any> {
  return new Promise((resolve, reject) => {
    const py = spawn("python3", [script, ...args], { cwd: process.cwd() });
    let stdout = "";
    let stderr = "";
    py.stdout.on("data", (d) => (stdout += d.toString()));
    py.stderr.on("data", (d) => (stderr += d.toString()));
    py.on("close", (code) => {
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(`Script ${script} exited with code ${code}: ${stderr}`));
      } else {
        try {
          // Find first '{' or '[' if there is logging before JSON
          const startIdx = Math.min(
            stdout.indexOf("{") !== -1 ? stdout.indexOf("{") : Infinity,
            stdout.indexOf("[") !== -1 ? stdout.indexOf("[") : Infinity
          );
          const cleanJson = startIdx !== Infinity ? stdout.slice(startIdx) : stdout;
          resolve(JSON.parse(cleanJson));
        } catch (e: any) {
          reject(new Error(`Failed to parse JSON from ${script}: ${e.message}. Output: ${stdout.slice(0, 300)}`));
        }
      }
    });
  });
}

// GET /api/ingestion/raw-logs - Retrieves raw ingestion logs from ICA and NOS
apiRouter.get("/ingestion/raw-logs", async (req, res) => {
  try {
    // 1. Query persisted raw ingestion logs from database
    const dbLogsRes = await query(`
      SELECT id, source, collected_at, file_name, record_count, status, raw_details, created_at
      FROM raw_ingestion_logs
      ORDER BY collected_at DESC
      LIMIT 50;
    `);

    let rawLogs = dbLogsRes.rows.map((row) => ({
      id: String(row.id),
      source: row.source as "ICA" | "NOS",
      collectedAt: new Date(row.collected_at).toISOString(),
      fileName: row.file_name,
      recordCount: Number(row.record_count) || 0,
      status: row.status as "SUCCESS" | "FAILED" | "PENDING",
      rawDetails: typeof row.raw_details === "string" ? JSON.parse(row.raw_details) : (row.raw_details || {}),
    }));

    // 2. Check if we have an ICA log; if none exists in DB, run ica_ingestion.py to generate and persist initial official baseline
    const hasIcaLog = rawLogs.some((l) => l.source === "ICA");
    if (!hasIcaLog) {
      try {
        const icaData = await runPythonScriptJson("ica_ingestion.py");
        if (icaData && icaData.id) {
          await query(
            `INSERT INTO raw_ingestion_logs (id, source, collected_at, file_name, record_count, status, raw_details, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               record_count = EXCLUDED.record_count,
               raw_details = EXCLUDED.raw_details;`,
            [
              icaData.id,
              "ICA",
              icaData.collectedAt || new Date().toISOString(),
              icaData.fileName || "ica_ranking_box_office_semanal.xlsx",
              icaData.recordCount || 0,
              icaData.status || "SUCCESS",
              JSON.stringify(icaData.rawDetails || {}),
            ]
          );

          rawLogs.unshift({
            id: icaData.id,
            source: "ICA",
            collectedAt: icaData.collectedAt || new Date().toISOString(),
            fileName: icaData.fileName || "ica_ranking_box_office_semanal.xlsx",
            recordCount: icaData.recordCount || 0,
            status: icaData.status || "SUCCESS",
            rawDetails: icaData.rawDetails || {},
          });
        }
      } catch (icaErr) {
        console.warn("Failed to auto-ingest initial ICA log:", icaErr);
      }
    }

    // 3. Complement with real collection_runs from NOS telemetry
    const runsRes = await query(`
      SELECT r.*, 
        (SELECT COUNT(*) FROM seat_snapshots WHERE collection_run_id = r.id) as real_snapshots
      FROM collection_runs r
      ORDER BY started_at DESC
      LIMIT 25;
    `);

    for (const run of runsRes.rows) {
      const runId = `nos-run-${run.id}`;
      // Check if already in rawLogs list
      if (!rawLogs.some((l) => l.id === runId || l.id === run.run_id)) {
        const isFailed = run.status === "FAILED";
        const isPending = run.status === "PENDING" || run.status === "RUNNING";
        const status = isFailed ? "FAILED" : isPending ? "PENDING" : "SUCCESS";
        const count = run.snapshots_created || Number(run.real_snapshots) || run.sessions_successful || 0;

        rawLogs.push({
          id: run.run_id || runId,
          source: "NOS",
          collectedAt: new Date(run.started_at).toISOString(),
          fileName: `cinemas.nos.pt/api/sessions_matrix_r${run.id}.json`,
          recordCount: count,
          status,
          rawDetails: {
            collector_version: run.collector_version || "2.0.0",
            trigger_source: run.trigger_source || "SCHEDULED",
            movies_found: run.movies_found || 0,
            sessions_found: run.sessions_found || 0,
            sessions_attempted: run.sessions_attempted || 0,
            sessions_successful: run.sessions_successful || 0,
            sessions_failed: run.sessions_failed || 0,
            snapshots_created: count,
            completed_at: run.completed_at ? new Date(run.completed_at).toISOString() : null,
            errors: run.errors || [],
          },
        });
      }
    }

    // Sort all logs by collectedAt descending
    rawLogs.sort((a, b) => new Date(b.collectedAt).getTime() - new Date(a.collectedAt).getTime());

    res.json(rawLogs);
  } catch (err: any) {
    console.error("Error retrieving raw ingestion logs:", err);
    res.status(500).json({ error: err.message });
  }
});

const CATEGORY_SLUGS: Record<string, string> = {
  "Family / Animation": "FAMILY",
  "Action / General": "ACTION_GENERAL",
  "Drama / Adult": "DRAMA_ADULT",
};

// GET /api/calibration/factors - returns active category and movie-level calibration gammas
apiRouter.get("/calibration/factors", async (req, res) => {
  try {
    const factorsRes = await query(`
      SELECT 
        cf.id,
        cf.movie_id,
        m.title as movie_title,
        cf.category,
        cf.gamma::float as gamma,
        cf.sample_count,
        cf.updated_at
      FROM calibration_factors cf
      LEFT JOIN movies m ON cf.movie_id = m.id
      ORDER BY cf.movie_id NULLS FIRST, cf.category ASC;
    `);

    const categoryFactors: Record<string, { categoryLabel: string; gamma: number; sample_count: number; updated_at: string }> = {};
    const movieFactors: Array<{
      movieId: number;
      movieTitle: string;
      category: string;
      gamma: number;
      sampleCount: number;
      updatedAt: string;
    }> = [];

    for (const r of factorsRes.rows) {
      if (r.movie_id === null) {
        const slug = CATEGORY_SLUGS[r.category] ?? r.category;
        categoryFactors[slug] = {
          categoryLabel: r.category,
          gamma: Number(r.gamma),
          sample_count: r.sample_count,
          updated_at: r.updated_at,
        };
      } else {
        movieFactors.push({
          movieId: r.movie_id,
          movieTitle: r.movie_title || "Unknown",
          category: r.category,
          gamma: Number(r.gamma),
          sampleCount: r.sample_count,
          updatedAt: r.updated_at,
        });
      }
    }

    res.json({
      categoryFactors,
      movieFactors,
      totalCategoryBaselines: Object.keys(categoryFactors).length,
      totalMovieFactors: movieFactors.length,
      emaAlpha: 0.70,
      clipMin: 0.50,
      clipMax: 1.30,
    });
  } catch (err: any) {
    console.error("Error fetching calibration factors:", err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/ingestion/trigger-ica - Manually triggers ICA scraping & calibration update
apiRouter.post("/ingestion/trigger-ica", async (req, res) => {
  try {
    // 1. Fetch real observed admissions-weighted reference prices from DB
    const moviePrices = await getMovieResolvedPricesForCalibration();
    const pricesJson = JSON.stringify(moviePrices);

    // 2. Run run_ica_calibration_update.py with real reference prices
    const calibrationOutput = await new Promise<any>((resolve, reject) => {
      const py = spawn(
        "python3",
        ["run_ica_calibration_update.py", "--prices-json", pricesJson],
        { cwd: process.cwd() }
      );

      let stdout = "";
      let stderr = "";

      py.stdout.on("data", (d) => (stdout += d.toString()));
      py.stderr.on("data", (d) => (stderr += d.toString()));

      py.on("close", (code) => {
        if (code !== 0) {
          return reject(new Error(`ICA calibration update script failed (exit code ${code}): ${stderr || stdout}`));
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve(parsed);
        } catch (jsonErr: any) {
          reject(new Error(`Failed to parse ICA calibration output: ${stdout || jsonErr.message}`));
        }
      });
    });

    if (!calibrationOutput.success) {
      throw new Error(calibrationOutput.error || "ICA calibration pipeline returned failure status.");
    }

    const logRecord = calibrationOutput.raw_log || calibrationOutput.log_record;

    // 3. Persist into raw_ingestion_logs
    if (logRecord && logRecord.id) {
      await query(
        `INSERT INTO raw_ingestion_logs (id, source, collected_at, file_name, record_count, status, raw_details, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           record_count = EXCLUDED.record_count,
           raw_details = EXCLUDED.raw_details;`,
        [
          logRecord.id,
          "ICA",
          logRecord.collectedAt || new Date().toISOString(),
          logRecord.fileName || "ica_ranking_box_office_semanal.xlsx",
          logRecord.recordCount || 0,
          logRecord.status || "SUCCESS",
          JSON.stringify(logRecord.rawDetails || {}),
        ]
      );
    }

    // 4. Sync factors into PostgreSQL calibration_factors table & trigger recalculation
    const syncStats = await syncCalibrationFactorsToDb(calibrationOutput);
    console.log(`[ICA Ingestion & Calibration] Sync results: ${syncStats.categoriesUpdated} categories updated, ${syncStats.moviesUpdated} movies updated, ${syncStats.snapshotsRecalculated} snapshots recalculated.`);

    res.json({
      success: true,
      message: `ICA official report ingested successfully. Calibrated ${syncStats.categoriesUpdated} category factors and ${syncStats.moviesUpdated} movie gammas. Recalculated ${syncStats.snapshotsRecalculated} performance snapshots.`,
      log: logRecord,
      calibration: {
        category_factors: calibrationOutput.category_factors,
        sample_counts: calibrationOutput.sample_counts,
        movie_factors: calibrationOutput.movie_factors,
        movies_updated: calibrationOutput.movies_updated,
      },
      syncStats,
    });
  } catch (err: any) {
    console.error("Error triggering ICA raw ingestion & calibration:", err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/ingestion/repair-ica-calibration - One-off repair resetting factors to weekly-only ICA baseline
apiRouter.post("/ingestion/repair-ica-calibration", async (req, res) => {
  try {
    await query("DELETE FROM calibration_factors WHERE movie_id IS NOT NULL;");
    const moviePrices = await getMovieResolvedPricesForCalibration();
    const pricesPayload = JSON.stringify({ weekly: moviePrices.weekly });

    const calibrationOutput = await new Promise<any>((resolve, reject) => {
      const py = spawn(
        "python3",
        ["run_ica_calibration_update.py", "--prices-json", pricesPayload, "--weekly-only", "--reset-first"],
        { cwd: process.cwd() }
      );

      let stdout = "";
      let stderr = "";

      py.stdout.on("data", (d) => (stdout += d.toString()));
      py.stderr.on("data", (d) => (stderr += d.toString()));

      py.on("close", (code) => {
        if (code !== 0) {
          return reject(new Error(`ICA calibration repair failed (exit code ${code}): ${stderr || stdout}`));
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve(parsed);
        } catch (jsonErr: any) {
          reject(new Error(`Failed to parse ICA repair output: ${stdout || jsonErr.message}`));
        }
      });
    });

    const syncStats = await syncCalibrationFactorsToDb(calibrationOutput);

    const targetMovies = await query(
      `SELECT cf.id, cf.movie_id, m.title, cf.category, cf.gamma, cf.sample_count, cf.updated_at
       FROM calibration_factors cf
       JOIN movies m ON cf.movie_id = m.id
       WHERE m.title ILIKE '%Homem-Aranha%' OR m.title ILIKE '%Odisseia%' OR m.title ILIKE '%Patrulha%'
       ORDER BY m.title;`
    );

    res.json({
      success: true,
      message: "ICA calibration factors reset and recomputed using weekly-only records.",
      repaired_movies: targetMovies.rows,
      syncStats,
    });
  } catch (err: any) {
    console.error("Error repairing ICA calibration factors:", err);
    res.status(500).json({ error: err.message });
  }
});

// Fallback 404 handler for any unmatched /api requests
apiRouter.use((req, res) => {
  res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl}` });
});

// Error handling middleware for /api routes
apiRouter.use((err: any, req: any, res: any, next: any) => {
  console.error("API Router Error:", err);
  res.status(500).json({ error: err?.message || "Internal server error" });
});
