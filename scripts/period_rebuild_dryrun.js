'use strict';

/**
 * Read-only dry-run script for Plan v2 period cycle rebuild.
 * Prints before/after diffs per couple room WITHOUT writing to PostgreSQL.
 *
 * Usage:
 *   node scripts/period_rebuild_dryrun.js
 *   node scripts/period_rebuild_dryrun.js --room <couple_room_id>
 */

require('dotenv').config();
const { initDB, getPool } = require('../src/config/database');
const { computeCyclesFromLogs } = require('../src/services/periodCycleEngine');
const { getLocalTodayYMD } = require('../src/controllers/period.controller');

async function main() {
    const roomIdx = process.argv.indexOf('--room');
    const targetRoomId = roomIdx >= 0 ? process.argv[roomIdx + 1] : null;

    await initDB();
    const pool = getPool();

    const roomsRes = targetRoomId
        ? await pool.query(
            `SELECT couple_room_id, tz_offset_minutes, last_period_date::text as last_period_date
             FROM couple_period_settings WHERE couple_room_id = $1`,
            [targetRoomId]
        )
        : await pool.query(
            `SELECT couple_room_id, tz_offset_minutes, last_period_date::text as last_period_date
             FROM couple_period_settings ORDER BY updated_at DESC`
        );

    console.log(`[DryRun] Scanning ${roomsRes.rows.length} couple room(s) (READ-ONLY)...`);
    let changedRooms = 0;

    for (const room of roomsRes.rows) {
        const roomId = room.couple_room_id;
        const todayYmd = getLocalTodayYMD(room.tz_offset_minutes ?? 420);
        const [logsRes, existingRes] = await Promise.all([
            pool.query(
                `SELECT log_date::text as log_date, flow_level, flow_intent, flow_source
                 FROM couple_period_daily_logs
                 WHERE couple_room_id = $1 AND flow_level > 0
                 ORDER BY log_date ASC`,
                [roomId]
            ),
            pool.query(
                `SELECT id, start_date::text as start_date, end_date::text as end_date,
                        cycle_length, period_duration, end_source, start_source, duration_reliable, notes
                 FROM couple_period_cycles
                 WHERE couple_room_id = $1
                 ORDER BY start_date ASC`,
                [roomId]
            ),
        ]);

        const rebuilt = computeCyclesFromLogs({
            logs: logsRes.rows,
            existingCycles: existingRes.rows,
            todayYmd,
        });

        const beforeSummary = existingRes.rows.map(c =>
            `${c.start_date}..${c.end_date || 'OPEN'}(len=${c.cycle_length},dur=${c.period_duration})`
        ).join(' | ');
        const afterSummary = rebuilt.cycles.map(c =>
            `${c.startDate}..${c.endDate || 'OPEN'}(len=${c.cycleLength},dur=${c.periodDuration},src=${c.endSource},rel=${c.durationReliable})`
        ).join(' | ');

        const lastChanged = room.last_period_date !== rebuilt.lastPeriodDate;
        const cyclesChanged = beforeSummary !== afterSummary || rebuilt.pendingFlowConfirmations.length > 0;
        if (lastChanged || cyclesChanged) {
            changedRooms += 1;
            console.log(`\nRoom: ${roomId} (today=${todayYmd})`);
            console.log(`  last_period_date: ${room.last_period_date} -> ${rebuilt.lastPeriodDate}`);
            console.log(`  BEFORE: ${beforeSummary || '(none)'}`);
            console.log(`  AFTER : ${afterSummary || '(none)'}`);
            if (rebuilt.pendingFlowConfirmations.length > 0) {
                console.log(`  PENDING FLOWS: ${JSON.stringify(rebuilt.pendingFlowConfirmations)}`);
            }
        }
    }

    console.log(`\n[DryRun] Done. Rooms with differences: ${changedRooms}/${roomsRes.rows.length}`);
    process.exit(0);
}

main().catch((err) => {
    console.error('[DryRun] Failed:', err);
    process.exit(1);
});
