/*
 * ONE-TIME CLEANUP: Keep only first and last seat_states per session
 *
 * This script creates a new table with only the first and last seat map for each session,
 * then swaps it with the existing seat_states table.
 *
 * RUN THIS DURING A MAINTENANCE WINDOW - pauses cron, map will be unavailable during swap.
 * After Neon's 1-day recovery window, purged data cannot be recovered.
 *
 * RECOMMENDED: Create a Neon branch first, test there, then run on production.
 */

-- 1. Create new table with same structure
CREATE TABLE seat_states_new (
    LIKE seat_states INCLUDING ALL
);

-- 2. Insert only first and last snapshot per session
-- For each session, keep the seat_states from the earliest and latest snapshot that has seat_states
INSERT INTO seat_states_new (
    snapshot_id, session_id, is_seat, is_available, state, room_seat_id
)
SELECT st.snapshot_id, st.session_id, st.is_seat, st.is_available, st.state, st.room_seat_id
FROM seat_states st
JOIN (
    -- Find first and last snapshot_id per session that has seat_states
    SELECT
        session_id,
        MIN(snapshot_id) as first_snapshot_id,
        MAX(snapshot_id) as last_snapshot_id
    FROM seat_states
    GROUP BY session_id
) fs ON st.session_id = fs.session_id
   AND (st.snapshot_id = fs.first_snapshot_id OR st.snapshot_id = fs.last_snapshot_id);

-- 3. Verify the new table has data
SELECT
    'seat_states_new' as tabela,
    pg_size_pretty(pg_total_relation_size('seat_states_new')) AS total,
    pg_size_pretty(pg_relation_size('seat_states_new')) AS dados,
    pg_size_pretty(pg_indexes_size('seat_states_new')) AS indices,
    COUNT(*) as linhas
FROM seat_states_new;

-- Compare with old
SELECT
    'seat_states (old)' as tabela,
    pg_size_pretty(pg_total_relation_size('seat_states')) AS total,
    pg_size_pretty(pg_relation_size('seat_states')) AS dados,
    pg_size_pretty(pg_indexes_size('seat_states')) AS indices,
    COUNT(*) as linhas
FROM seat_states;

-- 4. Swap tables (requires brief lock)
BEGIN;
    -- Rename old table away
    ALTER TABLE seat_states RENAME TO seat_states_old;

    -- Rename new table to production name
    ALTER TABLE seat_states_new RENAME TO seat_states;

    -- Recreate indexes on new table (they were copied by LIKE INCLUDING ALL)
    -- But we need to drop the idx_seat_states_room_seat_id as it's no longer needed
    DROP INDEX IF EXISTS idx_seat_states_room_seat_id;

    -- Also need to recreate foreign key constraints that were dropped by rename
    ALTER TABLE seat_states
        ADD CONSTRAINT seat_states_snapshot_id_fkey
        FOREIGN KEY (snapshot_id) REFERENCES seat_snapshots(id) ON DELETE CASCADE;

    ALTER TABLE seat_states
        ADD CONSTRAINT seat_states_session_id_fkey
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE;

    -- If room_seat_id FK exists, recreate it
    ALTER TABLE seat_states
        ADD CONSTRAINT seat_states_room_seat_id_fkey
        FOREIGN KEY (room_seat_id) REFERENCES room_seats(id) ON DELETE SET NULL;
COMMIT;

-- 5. Verify final state
SELECT
    'seat_states (final)' as tabela,
    pg_size_pretty(pg_total_relation_size('seat_states')) AS total,
    pg_size_pretty(pg_relation_size('seat_states')) AS dados,
    pg_size_pretty(pg_indexes_size('seat_states')) AS indices,
    COUNT(*) as linhas
FROM seat_states;

-- 6. Drop old table AFTER confirming everything works (wait 1+ days)
-- DROP TABLE seat_states_old;

-- 7. Run VACUUM FULL to reclaim space (requires exclusive lock, do during low traffic)
-- VACUUM FULL seat_states;