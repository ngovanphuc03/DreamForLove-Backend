const { getPool } = require('../config/database');
const logger = require('../config/logger');
const { getIO, isUserOnline } = require('../socket/socket.handler');
const { sendPushNotification } = require('../config/firebase');
const {
    PERIOD_THRESHOLDS,
    clampInt,
    normalizeYMD,
    diffDaysYMD,
    addDaysYMD,
    wilcoxFertilityForOffset,
    computeCyclesFromLogs,
    pickLhSurge,
    learnLutealLength,
    buildPredictionMeta,
    buildDayTimeline,
    buildPartnerCareForecast,
    tagNewClusterStarts,
} = require('../services/periodCycleEngine');

let tablesEnsured = false;
let ensuringPromise = null;
async function ensurePeriodTables(pool) {
    if (tablesEnsured) return;
    if (ensuringPromise) return ensuringPromise;
    ensuringPromise = (async () => {
        try {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS couple_period_settings (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    couple_room_id UUID NOT NULL UNIQUE REFERENCES couple_rooms(id) ON DELETE CASCADE,
                    female_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
                    last_period_date DATE DEFAULT NULL,
                    cycle_length INT NOT NULL DEFAULT 28,
                    period_duration INT NOT NULL DEFAULT 5,
                    notes TEXT DEFAULT '',
                    created_at TIMESTAMPTZ DEFAULT NOW(),
                    updated_at TIMESTAMPTZ DEFAULT NOW()
                );

                CREATE TABLE IF NOT EXISTS couple_period_daily_logs (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    couple_room_id UUID NOT NULL REFERENCES couple_rooms(id) ON DELETE CASCADE,
                    log_date DATE NOT NULL,
                    flow_level INT NOT NULL DEFAULT 0,
                    pain_level INT NOT NULL DEFAULT 0,
                    moods JSONB NOT NULL DEFAULT '[]'::jsonb,
                    symptoms JSONB NOT NULL DEFAULT '[]'::jsonb,
                    cervical_mucus VARCHAR(50) DEFAULT NULL,
                    temperature NUMERIC(4,2) DEFAULT NULL,
                    notes TEXT DEFAULT '',
                    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
                    created_at TIMESTAMPTZ DEFAULT NOW(),
                    updated_at TIMESTAMPTZ DEFAULT NOW(),
                    CONSTRAINT uq_period_daily_log UNIQUE (couple_room_id, log_date)
                );

                CREATE TABLE IF NOT EXISTS couple_period_cycles (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    couple_room_id UUID NOT NULL REFERENCES couple_rooms(id) ON DELETE CASCADE,
                    cycle_number INT NOT NULL DEFAULT 1,
                    start_date DATE NOT NULL,
                    end_date DATE,
                    cycle_length INT,
                    period_duration INT DEFAULT 5,
                    is_predicted BOOLEAN DEFAULT false,
                    notes TEXT,
                    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
                    created_at TIMESTAMPTZ DEFAULT NOW(),
                    updated_at TIMESTAMPTZ DEFAULT NOW(),
                    CONSTRAINT uq_room_cycle_start UNIQUE (couple_room_id, start_date)
                );
                CREATE INDEX IF NOT EXISTS idx_couple_period_cycles_room ON couple_period_cycles(couple_room_id, start_date DESC);

                ALTER TABLE couple_period_settings
                    ADD COLUMN IF NOT EXISTS female_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
                    ALTER COLUMN last_period_date DROP NOT NULL,
                    ADD COLUMN IF NOT EXISTS share_level VARCHAR(16) NOT NULL DEFAULT 'gentle',
                    ADD COLUMN IF NOT EXISTS hidden_for_room BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS tracking_goal VARCHAR(24) NOT NULL DEFAULT 'health',
                    ADD COLUMN IF NOT EXISTS tz_offset_minutes INT NOT NULL DEFAULT 420,
                    ADD COLUMN IF NOT EXISTS reminder_enabled BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS reminder_days_before INT NOT NULL DEFAULT 2,
                    ADD COLUMN IF NOT EXISTS reminder_ovulation BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS reminder_late BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS reminder_partner_before BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS reminder_hour INT NOT NULL DEFAULT 9,
                    ADD COLUMN IF NOT EXISTS pill_reminder_enabled BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS pill_reminder_time VARCHAR(5) NOT NULL DEFAULT '21:00',
                    ADD COLUMN IF NOT EXISTS luteal_length_override INT,
                    ADD COLUMN IF NOT EXISTS share_intimacy_with_partner BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS local_reminders_valid_until TIMESTAMPTZ DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS is_irregular BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS late_snooze_until DATE DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS last_prompt_dismissed_date DATE DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS hormonal_contraception BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS discreet_notifications BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS partner_discreet_notifications BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS partner_local_reminders_valid_until TIMESTAMPTZ DEFAULT NULL;

                ALTER TABLE couple_period_cycles
                    ADD COLUMN IF NOT EXISTS end_source VARCHAR(8) NOT NULL DEFAULT 'open',
                    ADD COLUMN IF NOT EXISTS start_source VARCHAR(8) NOT NULL DEFAULT 'log',
                    ADD COLUMN IF NOT EXISTS duration_reliable BOOLEAN NOT NULL DEFAULT TRUE;

                ALTER TABLE couple_period_daily_logs
                    ADD COLUMN IF NOT EXISTS lh_test VARCHAR(20),
                    ADD COLUMN IF NOT EXISTS intimacy VARCHAR(20),
                    ADD COLUMN IF NOT EXISTS contraceptive VARCHAR(50),
                    ADD COLUMN IF NOT EXISTS pain_meds BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS spotting BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS flow_intent VARCHAR(16) DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS flow_source VARCHAR(8) NOT NULL DEFAULT 'user',
                    ADD COLUMN IF NOT EXISTS flow_color VARCHAR(24) DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS intimacy_details JSONB NOT NULL DEFAULT '{}'::jsonb,
                    ADD COLUMN IF NOT EXISTS pill_status VARCHAR(24) DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS discharge_details JSONB NOT NULL DEFAULT '{}'::jsonb,
                    ADD COLUMN IF NOT EXISTS hcg_test VARCHAR(24) DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS digestion JSONB NOT NULL DEFAULT '[]'::jsonb,
                    ADD COLUMN IF NOT EXISTS supplements JSONB NOT NULL DEFAULT '[]'::jsonb,
                    ADD COLUMN IF NOT EXISTS lifestyle JSONB NOT NULL DEFAULT '{}'::jsonb;

                CREATE INDEX IF NOT EXISTS idx_period_daily_logs_hcg
                    ON couple_period_daily_logs (couple_room_id, log_date DESC)
                    WHERE hcg_test IS NOT NULL;

                CREATE INDEX IF NOT EXISTS idx_period_daily_logs_flow
                    ON couple_period_daily_logs (couple_room_id, log_date ASC)
                    WHERE flow_level > 0;

                CREATE TABLE IF NOT EXISTS couple_period_reminder_dispatches (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    couple_room_id UUID NOT NULL REFERENCES couple_rooms(id) ON DELETE CASCADE,
                    recipient_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    reminder_kind VARCHAR(32) NOT NULL,
                    target_date DATE NOT NULL,
                    sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    CONSTRAINT uq_period_reminder_dispatch UNIQUE (couple_room_id, recipient_user_id, reminder_kind, target_date)
                );
                CREATE INDEX IF NOT EXISTS idx_period_reminder_dispatch_room_date
                    ON couple_period_reminder_dispatches (couple_room_id, target_date DESC);

                CREATE TABLE IF NOT EXISTS couple_period_care_events (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    couple_room_id UUID NOT NULL REFERENCES couple_rooms(id) ON DELETE CASCADE,
                    sender_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    event_type VARCHAR(16) NOT NULL CHECK (event_type IN ('sos', 'care', 'thanks')),
                    action_type VARCHAR(32) DEFAULT NULL,
                    symptom VARCHAR(64) DEFAULT NULL,
                    message TEXT NOT NULL,
                    parent_event_id UUID REFERENCES couple_period_care_events(id) ON DELETE SET NULL,
                    acknowledged_at TIMESTAMPTZ DEFAULT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                CREATE INDEX IF NOT EXISTS idx_period_care_events_room_recent
                    ON couple_period_care_events (couple_room_id, created_at DESC);
            `);
            tablesEnsured = true;
        } catch (err) {
            ensuringPromise = null;
            logger.warn('[Period] ensurePeriodTables warning:', err.message);
        }
    })();
    return ensuringPromise;
}

/**
 * Computes current calendar date YYYY-MM-DD in user's local timezone (defaults to UTC+7 Vietnam).
 */
function getLocalTodayYMD(tzOffsetMinutes = 420, now = new Date()) {
    const safeOffset = clampInt(tzOffsetMinutes, -720, 840, 420);
    const shifted = new Date(now.getTime() + safeOffset * 60000);
    return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
}

function hasExplicitTzParam(req) {
    const raw =
        req?.body?.tzOffsetMinutes ??
        req?.body?.tz_offset_minutes ??
        req?.headers?.['x-timezone-offset'] ??
        req?.query?.tzOffsetMinutes;
    return raw !== undefined && raw !== null && String(raw).trim() !== '';
}

function hasExplicitClockParam(req) {
    if (hasExplicitTzParam(req)) return true;
    const rawDate =
        req?.headers?.['x-client-date'] ??
        req?.body?.clientDate ??
        req?.query?.clientDate;
    return Boolean(normalizeYMD(rawDate));
}

function parseTzOffsetMinutes(req, fallback = 420) {
    const raw =
        req?.body?.tzOffsetMinutes ??
        req?.body?.tz_offset_minutes ??
        req?.headers?.['x-timezone-offset'] ??
        req?.query?.tzOffsetMinutes;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return clampInt(fallback, -720, 840, 420);
    }
    return clampInt(raw, -720, 840, fallback);
}

/**
 * Single authoritative source for today's local YYYY-MM-DD across all endpoints.
 * Prefers X-Client-Date (validated within ±1 day of tzOffset clock) to avoid midnight drift.
 */
function resolveTodayYmd(req, savedTzOffset = 420, now = new Date()) {
    const tzOffset = parseTzOffsetMinutes(req, savedTzOffset);
    const offsetToday = getLocalTodayYMD(tzOffset, now);
    const rawClientDate =
        req?.headers?.['x-client-date'] ??
        req?.body?.clientDate ??
        req?.query?.clientDate;
    const clientDate = normalizeYMD(rawClientDate);
    if (clientDate && Math.abs(diffDaysYMD(offsetToday, clientDate)) <= 1) {
        return { todayYmd: clientDate, tzOffset };
    }
    return { todayYmd: offsetToday, tzOffset };
}

/**
 * Serializes all Period mutations per couple room via PostgreSQL advisory transaction lock.
 */
async function withPeriodTx(pool, coupleRoomId, fn) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(
            `SELECT pg_advisory_xact_lock(hashtext('period:' || $1))`,
            [String(coupleRoomId)]
        );
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Thin SQL persistence wrapper around pure computeCyclesFromLogs().
 * Uses UPSERT by (couple_room_id, start_date) so existing cycle.id & notes are preserved;
 * deletes only cycles that genuinely disappeared; syncs last_period_date (NULL when empty).
 */
async function rebuildCyclesFromLogs(client, coupleRoomId, userId, todayYmd) {
    const [logsRes, existingCyclesRes] = await Promise.all([
        client.query(
            `SELECT log_date::text as log_date, flow_level, flow_intent, flow_source
             FROM couple_period_daily_logs
             WHERE couple_room_id = $1 AND flow_level > 0
             ORDER BY log_date ASC`,
            [coupleRoomId]
        ),
        client.query(
            `SELECT id, start_date::text as start_date, end_date::text as end_date,
                    end_source, start_source, notes, period_duration, cycle_length
             FROM couple_period_cycles
             WHERE couple_room_id = $1
             ORDER BY start_date ASC`,
            [coupleRoomId]
        ),
    ]);

    const rebuilt = computeCyclesFromLogs({
        logs: logsRes.rows,
        existingCycles: existingCyclesRes.rows,
        todayYmd,
    });

    const keepStartDates = rebuilt.cycles.map(c => c.startDate);
    if (keepStartDates.length === 0) {
        await client.query(
            `DELETE FROM couple_period_cycles WHERE couple_room_id = $1`,
            [coupleRoomId]
        );
    } else {
        await client.query(
            `DELETE FROM couple_period_cycles
             WHERE couple_room_id = $1 AND NOT (start_date = ANY($2::date[]))`,
            [coupleRoomId, keepStartDates]
        );
    }

    for (const c of rebuilt.cycles) {
        await client.query(
            `INSERT INTO couple_period_cycles (
                couple_room_id, cycle_number, start_date, end_date,
                cycle_length, period_duration, end_source, start_source,
                duration_reliable, notes, created_by, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
             ON CONFLICT (couple_room_id, start_date)
             DO UPDATE SET
                cycle_number = EXCLUDED.cycle_number,
                end_date = EXCLUDED.end_date,
                cycle_length = EXCLUDED.cycle_length,
                period_duration = EXCLUDED.period_duration,
                end_source = EXCLUDED.end_source,
                duration_reliable = EXCLUDED.duration_reliable,
                updated_at = NOW()`,
            [
                coupleRoomId,
                c.cycleNumber,
                c.startDate,
                c.endDate,
                c.cycleLength,
                c.periodDuration,
                c.endSource,
                c.startSource,
                c.durationReliable,
                c.notes,
                userId,
            ]
        );
    }

    await client.query(
        `UPDATE couple_period_settings
         SET last_period_date = $2, updated_at = NOW()
         WHERE couple_room_id = $1`,
        [coupleRoomId, rebuilt.lastPeriodDate]
    );

    const prevStartDates = new Set(existingCyclesRes.rows.map(r => r.start_date));
    const addedCycleStarts = rebuilt.cycles
        .filter(c => !prevStartDates.has(c.startDate))
        .map(c => c.startDate);

    return { ...rebuilt, addedCycleStarts };
}

/**
 * Computes the safe bleeding-clear span [startDate..endSpan] for undoing/deleting a cycle.
 * For open cycles (endDate === null), bounds span by the next cycle start - 1 and MAX_PERIOD_DURATION
 * so days 2..14 of an open cycle cannot resurrect a phantom cycle on rebuild.
 */
async function resolveCycleClearSpanEnd(client, coupleRoomId, startDate, endDate) {
    if (endDate) return endDate;
    const maxEnd = addDaysYMD(startDate, PERIOD_THRESHOLDS.MAX_PERIOD_DURATION - 1);
    const nextRes = await client.query(
        `SELECT start_date::text as start_date
         FROM couple_period_cycles
         WHERE couple_room_id = $1 AND start_date > $2::date
         ORDER BY start_date ASC LIMIT 1`,
        [coupleRoomId, startDate]
    );
    if (nextRes.rows.length === 0) return maxEnd;
    const dayBeforeNext = addDaysYMD(nextRes.rows[0].start_date, -1);
    return diffDaysYMD(dayBeforeNext, maxEnd) > 0 ? dayBeforeNext : maxEnd;
}

function extractRemindersFromRow(row) {
    const rawTime = String(row?.pill_reminder_time || '21:00').trim();
    const validTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(rawTime) ? rawTime : '21:00';
    return {
        enabled: row?.reminder_enabled !== false,
        daysBefore: clampInt(row?.reminder_days_before, 1, 5, 2),
        ovulation: row?.reminder_ovulation !== false,
        late: row?.reminder_late !== false,
        partnerBefore: row?.reminder_partner_before !== false,
        hour: clampInt(row?.reminder_hour, 7, 22, 9),
        pillEnabled: row?.pill_reminder_enabled === true,
        pillTime: validTime,
        discreetMode: row?.discreet_notifications === true,
        partnerDiscreetMode: row?.partner_discreet_notifications === true,
    };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Loads the last 24h SOS -> Care -> Thanks loop for a couple room.
 * Safe against partial mock pools in unit tests.
 */
async function loadRecentCareLoop(pool, coupleRoomId, femaleUserId = null) {
    try {
        const res = await pool.query(
            `SELECT e.id, e.sender_user_id, e.event_type, e.action_type, e.symptom, e.message,
                    e.parent_event_id, e.acknowledged_at, e.created_at,
                    u.display_name AS sender_name
             FROM couple_period_care_events e
             LEFT JOIN users u ON u.id = e.sender_user_id
             WHERE e.couple_room_id = $1
               AND e.created_at >= NOW() - INTERVAL '24 hours'
             ORDER BY e.created_at DESC
             LIMIT 40`,
            [coupleRoomId]
        );
        const rows = Array.isArray(res?.rows) ? res.rows : [];
        if (rows.length === 0) {
            return { activeSos: null, latestCareEvent: null, careTimeline: [] };
        }

        const femaleIdStr = femaleUserId ? String(femaleUserId) : null;
        const toIso = (v) => (v instanceof Date ? v.toISOString() : (v ? String(v) : null));
        const normalized = rows
            .filter(r => r && r.event_type && r.message)
            .map(r => ({
                id: String(r.id || ''),
                eventType: String(r.event_type),
                senderId: r.sender_user_id ? String(r.sender_user_id) : null,
                senderName: r.sender_name || 'Người thương',
                actionType: r.action_type || null,
                symptom: r.symptom || null,
                message: String(r.message),
                parentEventId: r.parent_event_id ? String(r.parent_event_id) : null,
                acknowledgedAt: toIso(r.acknowledged_at),
                createdAt: toIso(r.created_at),
            }));

        const isFromFemale = (e) => !femaleIdStr || !e.senderId || e.senderId === femaleIdStr;
        const isFromPartner = (e) => !femaleIdStr || !e.senderId || e.senderId !== femaleIdStr;

        const latestCare = normalized.find(e => e.eventType === 'care' && isFromPartner(e)) || null;
        const latestSos = normalized.find(e => e.eventType === 'sos' && isFromFemale(e)) || null;

        let activeSos = null;
        if (latestSos && !latestSos.acknowledgedAt) {
            const sosMs = latestSos.createdAt ? new Date(latestSos.createdAt).getTime() : 0;
            const careMs = latestCare?.createdAt ? new Date(latestCare.createdAt).getTime() : -1;
            if (!latestCare || sosMs > careMs) {
                activeSos = latestSos;
            }
        }

        let latestCareEvent = null;
        if (latestCare) {
            const careMs = latestCare.createdAt ? new Date(latestCare.createdAt).getTime() : 0;
            const thanksMatch = normalized.find((e) => {
                if (e.eventType !== 'thanks' || !isFromFemale(e)) return false;
                if (e.parentEventId && latestCare.id) {
                    return e.parentEventId === latestCare.id;
                }
                const tMs = e.createdAt ? new Date(e.createdAt).getTime() : 0;
                return tMs >= careMs;
            }) || null;
            latestCareEvent = {
                ...latestCare,
                thankedByGirl: Boolean(thanksMatch),
                thankedAt: thanksMatch?.createdAt || null,
            };
        }

        return {
            activeSos,
            latestCareEvent,
            careTimeline: normalized.slice(0, 6),
        };
    } catch (_) {
        return { activeSos: null, latestCareEvent: null, careTimeline: [] };
    }
}

/**
 * Resolves and enforces whether the caller is the female cycle owner in the couple room.
 */
async function resolveFemaleOwnerContext(pool, coupleRoomId, userId) {
    const res = await pool.query(
        `SELECT female_user_id, last_period_date::text as last_period_date, share_level, hidden_for_room,
                share_intimacy_with_partner, tz_offset_minutes
         FROM couple_period_settings
         WHERE couple_room_id = $1`,
        [coupleRoomId]
    );
    const row = res.rows[0] || null;
    let femaleUserId = row?.female_user_id || null;
    if (!femaleUserId) {
        const femaleRes = await pool.query(
            `SELECT u.id
             FROM users u
             JOIN couple_rooms cr ON (u.id = cr.user_a_id OR u.id = cr.user_b_id)
             WHERE cr.id = $1 AND u.gender = 'female'
             ORDER BY (cr.user_a_id = u.id) DESC, u.created_at ASC
             LIMIT 1`,
            [coupleRoomId]
        );
        if (femaleRes.rows.length > 0) {
            femaleUserId = femaleRes.rows[0].id;
            await pool.query(
                `INSERT INTO couple_period_settings (couple_room_id, female_user_id, updated_at)
                 VALUES ($1, $2, NOW())
                 ON CONFLICT (couple_room_id)
                 DO UPDATE SET female_user_id = COALESCE(couple_period_settings.female_user_id, $2), updated_at = NOW()`,
                [coupleRoomId, femaleUserId]
            );
        }
    }

    let userGender = null;
    if (!femaleUserId && userId) {
        const gRes = await pool.query('SELECT gender FROM users WHERE id = $1', [userId]);
        userGender = gRes.rows[0]?.gender || null;
    }

    const isOwner = femaleUserId
        ? femaleUserId === userId
        : (userGender === 'female');

    return {
        isOwner,
        femaleUserId,
        userGender,
        hasConfiguredDate: Boolean(row?.last_period_date),
        shareLevel: row?.share_level || 'gentle',
        hiddenForRoom: Boolean(row?.hidden_for_room),
        shareIntimacyWithPartner: Boolean(row?.share_intimacy_with_partner),
        tzOffsetMinutes: clampInt(row?.tz_offset_minutes, -720, 840, 420),
    };
}

/**
 * Flo-Style Intelligent Biorhythm Analytics:
 * Computes adaptive moving averages (recency weighted), cycle variance (regularity),
 * outlier filtering, shortest/longest cycles, and database cycle-length persistence.
 */
async function computeCycleStats(pool, coupleRoomId, baseCycleLength = 28, basePeriodDuration = 5) {
    await ensurePeriodTables(pool);

    const res = await pool.query(
        `SELECT id, cycle_number, start_date::text as start_date, end_date::text as end_date,
                cycle_length, period_duration, is_predicted, notes,
                end_source, start_source, duration_reliable, created_at
         FROM couple_period_cycles
         WHERE couple_room_id = $1
         ORDER BY start_date DESC
         LIMIT 24`,
        [coupleRoomId]
    );

    const cycles = res.rows;
    if (!cycles.length) {
        return {
            hasHistory: false,
            avgCycleLength: baseCycleLength,
            avgPeriodDuration: basePeriodDuration,
            regularity: 'regular',
            regularityLabel: 'Chưa có đủ chu kỳ để đo lường',
            shortestCycle: baseCycleLength,
            longestCycle: baseCycleLength,
            stdDev: 0,
            unreliableSingleDayCount: 0,
            totalCyclesRecorded: 0,
            cycles: [],
            medicalAssessment: evaluateFIGOHealth(baseCycleLength, basePeriodDuration, 'regular', []),
        };
    }

    const storedLengths = []; // 15..120 for FIGO & anomaly visibility
    const validDurations = []; // reliable durations only (excludes single-day forgotten logs)
    let unreliableSingleDayCount = 0;

    for (let i = 0; i < cycles.length; i++) {
        const c = cycles[i];
        let len = c.cycle_length;
        if (!len && i > 0) {
            const rawDiff = diffDaysYMD(c.start_date, cycles[i - 1].start_date);
            if (rawDiff >= PERIOD_THRESHOLDS.STORE_MIN_CYCLE && rawDiff <= PERIOD_THRESHOLDS.STORE_MAX_CYCLE) {
                len = rawDiff;
                c.cycle_length = len;
            }
        }
        if (len && len >= PERIOD_THRESHOLDS.STORE_MIN_CYCLE && len <= PERIOD_THRESHOLDS.STORE_MAX_CYCLE) {
            storedLengths.push(len);
        }

        const reliable = c.duration_reliable !== false;
        let dur = c.period_duration;
        if (c.end_date && c.start_date) {
            const computedDur = diffDaysYMD(c.start_date, c.end_date) + 1;
            if (reliable || c.end_source === 'manual') {
                dur = computedDur;
                c.period_duration = dur;
            } else {
                dur = null;
                c.period_duration = null;
                if (computedDur === 1) unreliableSingleDayCount += 1;
            }
        } else if (!reliable) {
            dur = null;
        }
        if (reliable && dur && dur >= 2 && dur <= PERIOD_THRESHOLDS.MAX_PERIOD_DURATION) {
            validDurations.push(dur);
        }
    }

    // Filter outliers (21..45) strictly for weighted prediction average — NEVER for FIGO!
    const predictLengths = storedLengths.filter(
        l => l >= PERIOD_THRESHOLDS.PREDICT_MIN_CYCLE && l <= PERIOD_THRESHOLDS.PREDICT_MAX_CYCLE
    );
    const candidateLengths = predictLengths.length > 0 ? predictLengths : storedLengths;

    let avgCycleLength = baseCycleLength;
    if (candidateLengths.length > 0) {
        if (candidateLengths.length === 1) {
            avgCycleLength = candidateLengths[0];
        } else if (candidateLengths.length === 2) {
            avgCycleLength = Math.round(candidateLengths[0] * 0.60 + candidateLengths[1] * 0.40);
        } else if (candidateLengths.length === 3) {
            avgCycleLength = Math.round(candidateLengths[0] * 0.50 + candidateLengths[1] * 0.30 + candidateLengths[2] * 0.20);
        } else {
            avgCycleLength = Math.round(
                candidateLengths[0] * 0.40 +
                candidateLengths[1] * 0.30 +
                candidateLengths[2] * 0.20 +
                candidateLengths[3] * 0.10
            );
        }
    }

    let avgPeriodDuration = basePeriodDuration;
    if (validDurations.length > 0) {
        if (validDurations.length === 1) {
            avgPeriodDuration = validDurations[0];
        } else {
            const sum = validDurations.reduce((a, b) => a + b, 0);
            avgPeriodDuration = Math.round(sum / validDurations.length);
        }
    }

    let regularity = 'regular';
    let regularityLabel = 'Chu kỳ rất đều đặn';
    let stdDev = 0;
    if (candidateLengths.length >= 2) {
        const mean = candidateLengths.reduce((a, b) => a + b, 0) / candidateLengths.length;
        const variance = candidateLengths.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / candidateLengths.length;
        stdDev = Math.sqrt(variance);

        if (stdDev <= 2.0) {
            regularity = 'regular';
            regularityLabel = `Chu kỳ cực đều (±${stdDev.toFixed(1)} ngày)`;
        } else if (stdDev <= 4.5) {
            regularity = 'slightly_irregular';
            regularityLabel = `Chu kỳ tương đối đều (±${stdDev.toFixed(1)} ngày)`;
        } else {
            regularity = 'irregular';
            regularityLabel = `Chu kỳ có biến động (±${stdDev.toFixed(1)} ngày)`;
        }
    }

    const shortestCycle = storedLengths.length ? Math.min(...storedLengths) : baseCycleLength;
    const longestCycle = storedLengths.length ? Math.max(...storedLengths) : baseCycleLength;
    const finalAvgCycle = clampInt(avgCycleLength, 20, 45, 28);
    const finalAvgDuration = clampInt(avgPeriodDuration, 2, 10, 5);

    // FIGO receives ALL stored cycles (15..120) so short/long anomalies are never masked!
    const medicalAssessment = evaluateFIGOHealth(finalAvgCycle, finalAvgDuration, regularity, cycles);

    return {
        hasHistory: storedLengths.length > 0 || cycles.length > 0,
        avgCycleLength: finalAvgCycle,
        avgPeriodDuration: finalAvgDuration,
        regularity,
        regularityLabel,
        shortestCycle,
        longestCycle,
        stdDev: Number(stdDev.toFixed(2)),
        predictLengths: candidateLengths,
        unreliableSingleDayCount,
        totalCyclesRecorded: cycles.length,
        cycles,
        medicalAssessment,
    };
}

/**
 * Clinical assessment according to FIGO (2018) & ACOG Menstrual Disorders Guidelines.
 */
function evaluateFIGOHealth(avgCycleLength, avgPeriodDuration, regularity, cycles = []) {
    const riskFlags = [];
    let status = 'healthy';
    let title = 'Sức khỏe kinh nguyệt bình thường (Chuẩn FIGO 2018)';
    let details = 'Các chỉ số chu kỳ và thời gian hành kinh nằm trong ngưỡng sinh lý bình thường theo chuẩn Liên đoàn Phụ Sản Quốc tế (FIGO).';
    const recommendations = [];

    const rawCycleLens = cycles
        .map(c => c.cycle_length ?? c.cycleLength)
        .filter(l => Number.isFinite(l) && l >= PERIOD_THRESHOLDS.STORE_MIN_CYCLE && l <= PERIOD_THRESHOLDS.STORE_MAX_CYCLE);
    const hasShortAnomaly = avgCycleLength < 24 || rawCycleLens.some(l => l < 24);
    const hasLongAnomaly = avgCycleLength > 38 || rawCycleLens.some(l => l > 38);

    if (hasShortAnomaly) {
        riskFlags.push({
            type: 'polymenorrhea',
            severity: 'warning',
            label: 'Chu kỳ ngắn (< 24 ngày)',
            description: 'Chu kỳ dưới 24 ngày có thể liên quan đến pha hoàng thể ngắn hoặc rối loạn phóng noãn.',
            advice: 'Nên theo dõi thêm 2–3 chu kỳ liên tiếp hoặc trao đổi bác sĩ phụ khoa nếu kèm mệt mỏi.',
        });
        status = 'needs_attention';
        title = 'Chu kỳ ngắn hơn mức chuẩn FIGO';
    }
    if (hasLongAnomaly) {
        riskFlags.push({
            type: 'oligomenorrhea',
            severity: 'warning',
            label: 'Chu kỳ dài (> 38 ngày)',
            description: 'Chu kỳ thưa trên 38 ngày thường liên quan đến căng thẳng kéo dài, nội tiết tố hoặc buồng trứng đa nang.',
            advice: 'Bạn nên nghỉ ngơi điều độ, ghi thêm thân nhiệt BBT / que LH và khám phụ khoa định kỳ.',
        });
        status = 'needs_attention';
        title = 'Chu kỳ kéo dài hơn mức chuẩn (> 38 ngày)';
    }

    if (avgPeriodDuration > 8) {
        riskFlags.push({
            type: 'menorrhagia',
            severity: 'alert',
            label: 'Kỳ kinh kéo dài (> 8 ngày)',
            description: 'Thời gian hành kinh trên 8 ngày dễ gây thiếu sắt và cần kiểm tra niêm mạc tử cung.',
            advice: 'Nên bổ sung sắt qua thực phẩm và thăm khám bác sĩ sản phụ khoa sớm.',
        });
        status = 'alert';
        title = 'Cần lưu ý: Thời gian hành kinh kéo dài (> 8 ngày)';
    } else if (avgPeriodDuration <= 2 && cycles.length >= 2) {
        riskFlags.push({
            type: 'hypomenorrhea',
            severity: 'info',
            label: 'Số ngày kinh ngắn (≤ 2 ngày)',
            description: 'Lượng kinh ít có thể do stress, thiếu ngủ hoặc ảnh hưởng nội tiết.',
            advice: 'Giữ ấm bụng, ngủ đủ giấc và tiếp tục ghi chép thêm.',
        });
    }

    if (regularity === 'irregular') {
        riskFlags.push({
            type: 'irregular_variation',
            severity: 'warning',
            label: 'Độ dài các chu kỳ dao động nhiều',
            description: 'Chênh lệch nhiều ngày giữa các chu kỳ khiến dự đoán theo lịch thuần túy kém chính xác hơn.',
            advice: 'Nên kết hợp ghi que thử rụng trứng LH hoặc thân nhiệt BBT sáng để xác định ngày rụng trứng chính xác.',
        });
        if (status === 'healthy') status = 'needs_attention';
    }

    if (riskFlags.length === 0) {
        recommendations.push('Duy trì ăn uống đủ sắt, rau xanh và uống đủ 2 lít nước ấm mỗi ngày.');
        recommendations.push('Vận động nhẹ (yoga, đi bộ) giúp lưu thông tuần hoàn vùng chậu và giảm đau bụng kinh.');
        recommendations.push('Khám phụ khoa định kỳ 6–12 tháng/lần để an tâm toàn diện.');
    }

    return {
        status,
        title,
        details,
        normalCycleRange: '24–38 ngày (FIGO 2018)',
        normalFlowRange: '3–8 ngày',
        riskFlags,
        recommendations,
        disclaimer: 'Hồ sơ sàng lọc FIGO chỉ mang tính tham khảo từ nhật ký của bạn, không thay thế chẩn đoán trực tiếp từ bác sĩ.',
    };
}

/**
 * Sensiplan/Flo-grade BBT shift detector:
 * - Excludes fever (> 37.5°C) and implausible readings (< 35.8°C)
 * - Requires 5 baseline days + 3 elevated readings (>= baseline + 0.18°C)
 * - Enforces contiguous spacing (<= 2 days gap across the shift) within a <= 14-day span.
 */
function detectBbtShift(logs = []) {
    const byDate = new Map();
    for (const l of logs) {
        const ymd = normalizeYMD(l.log_date ?? l.logDate);
        if (!ymd) continue;
        const tempNum = l.temperature !== null && l.temperature !== undefined
            ? parseFloat(l.temperature)
            : NaN;
        if (!Number.isFinite(tempNum) || tempNum < 35.8 || tempNum > 37.5) continue;
        byDate.set(ymd, { logDate: ymd, tempNum });
    }

    const sorted = Array.from(byDate.values()).sort((a, b) => diffDaysYMD(b.logDate, a.logDate));
    if (sorted.length < 8) {
        return { detected: false, ovulationDate: null };
    }

    for (let i = 5; i <= sorted.length - 3; i++) {
        const baselineWindow = sorted.slice(i - 5, i);
        const elevatedWindow = sorted.slice(i, i + 3);
        const totalSpan = diffDaysYMD(baselineWindow[0].logDate, elevatedWindow[2].logDate);
        if (totalSpan > 14) continue;

        const gap1 = diffDaysYMD(baselineWindow[4].logDate, elevatedWindow[0].logDate);
        const gap2 = diffDaysYMD(elevatedWindow[0].logDate, elevatedWindow[1].logDate);
        const gap3 = diffDaysYMD(elevatedWindow[1].logDate, elevatedWindow[2].logDate);
        if (gap1 > 2 || gap2 > 2 || gap3 > 2) continue;

        const baselineAvg = baselineWindow.reduce((sum, item) => sum + item.tempNum, 0) / 5;
        if (elevatedWindow.every(item => item.tempNum >= baselineAvg + 0.18)) {
            return {
                detected: true,
                ovulationDate: baselineWindow[4].logDate,
            };
        }
    }

    return { detected: false, ovulationDate: null };
}

/**
 * Group bleeding YYYY-MM-DD dates into Flo-consistent cycle blocks (max gap <= 2 days inside one flow).
 */
function groupPeriodDatesIntoCycles(rawDates = []) {
    const unique = Array.from(
        new Set(rawDates.map(normalizeYMD).filter(Boolean))
    ).sort((a, b) => diffDaysYMD(b, a));

    if (!unique.length) return [];

    const groups = [];
    let current = {
        startDate: unique[0],
        endDate: unique[0],
        dates: [unique[0]],
    };

    for (let i = 1; i < unique.length; i++) {
        const d = unique[i];
        const gap = diffDaysYMD(current.endDate, d);
        const span = diffDaysYMD(current.startDate, d) + 1;
        if (gap <= PERIOD_THRESHOLDS.MERGE_MAX_GAP_DAYS && span <= PERIOD_THRESHOLDS.MAX_PERIOD_DURATION) {
            current.endDate = d;
            current.dates.push(d);
        } else {
            groups.push(current);
            current = { startDate: d, endDate: d, dates: [d] };
        }
    }
    groups.push(current);

    return groups.map((g, idx) => {
        const nextGroup = groups[idx + 1];
        const rawLen = nextGroup ? diffDaysYMD(g.startDate, nextGroup.startDate) : null;
        const cycleLength = rawLen && rawLen >= PERIOD_THRESHOLDS.STORE_MIN_CYCLE && rawLen <= PERIOD_THRESHOLDS.STORE_MAX_CYCLE
            ? rawLen
            : null;
        const periodDuration = clampInt(diffDaysYMD(g.startDate, g.endDate) + 1, 1, PERIOD_THRESHOLDS.MAX_PERIOD_DURATION, 1);
        return {
            startDate: g.startDate,
            endDate: g.endDate,
            periodDuration,
            cycleLength,
        };
    });
}

/**
 * Aggregate symptom & mood patterns by cycle phase from up to 90 days of logs.
 */
function computeSymptomPatterns(logs = [], cycles = [], avgCycleLength = 28, avgPeriodDuration = 5, lutealLength = 14, hormonalContraception = false) {
    const sortedCycles = [...cycles]
        .filter(c => normalizeYMD(c.start_date))
        .sort((a, b) => diffDaysYMD(normalizeYMD(b.start_date), normalizeYMD(a.start_date)));

    const phaseOrder = hormonalContraception
        ? [
            { key: 'menstrual', name: 'Kỳ Nghỉ Thuốc' },
            { key: 'follicular', name: 'Chu Kỳ Dùng Thuốc' },
            { key: 'luteal', name: 'Sắp Tới Kỳ Nghỉ Thuốc' },
        ]
        : [
            { key: 'menstrual', name: 'Pha Hành Kinh' },
            { key: 'follicular', name: 'Pha Nang Trứng' },
            { key: 'ovulation', name: 'Cửa Sổ Rụng Trứng' },
            { key: 'luteal', name: 'Pha Hoàng Thể' },
        ];

    const buckets = new Map();
    for (const p of phaseOrder) {
        buckets.set(p.key, {
            phase: p.key,
            phaseName: p.name,
            totalLogs: 0,
            symptoms: new Map(),
            moods: new Map(),
        });
    }

    for (const log of logs) {
        const logYmd = normalizeYMD(log.log_date ?? log.logDate);
        if (!logYmd) continue;
        const symptoms = Array.isArray(log.symptoms) ? log.symptoms : [];
        const moods = Array.isArray(log.moods) ? log.moods : [];
        if (symptoms.length === 0 && moods.length === 0) continue;

        let phaseKey = 'follicular';
        const flow = parseInt(log.flow_level ?? 0, 10) || 0;
        if (flow > 0) {
            phaseKey = 'menstrual';
        } else if (!hormonalContraception && (log.lh_test === 'positive' || log.lh_test === 'peak')) {
            phaseKey = 'ovulation';
        } else if (sortedCycles.length > 0) {
            let matchedCycle = null;
            for (const c of sortedCycles) {
                const startYmd = normalizeYMD(c.start_date);
                if (diffDaysYMD(startYmd, logYmd) >= 0) {
                    matchedCycle = c;
                }
            }
            matchedCycle = matchedCycle || sortedCycles[0];
            const startYmd = normalizeYMD(matchedCycle.start_date);
            const len = clampInt(matchedCycle.cycle_length || avgCycleLength, 20, 45, 28);
            const dur = clampInt(matchedCycle.period_duration || avgPeriodDuration, 2, 10, 5);
            const ovulDay = Math.max(dur + 2, len - clampInt(lutealLength, 10, 17, 14));
            const day = diffDaysYMD(startYmd, logYmd) + 1;

            if (day >= 1 && day <= dur) phaseKey = 'menstrual';
            else if (hormonalContraception) phaseKey = day >= len - 3 ? 'luteal' : 'follicular';
            else if (day >= ovulDay - 5 && day <= ovulDay) phaseKey = 'ovulation';
            else if (day < ovulDay - 5 && day > 0) phaseKey = 'follicular';
            else phaseKey = 'luteal';
        }

        const bucket = buckets.get(phaseKey);
        if (!bucket) continue;
        bucket.totalLogs += 1;
        for (const s of symptoms) {
            const name = String(s).trim();
            if (name) bucket.symptoms.set(name, (bucket.symptoms.get(name) || 0) + 1);
        }
        for (const m of moods) {
            const name = String(m).trim();
            if (name) bucket.moods.set(name, (bucket.moods.get(name) || 0) + 1);
        }
    }

    const toTopList = (map) => Array.from(map.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([name, count]) => ({ name, count }));

    return phaseOrder
        .map(p => {
            const b = buckets.get(p.key);
            if (!b || b.totalLogs === 0) return null;
            return {
                phase: b.phase,
                phaseName: b.phaseName,
                totalLogs: b.totalLogs,
                topSymptoms: toTopList(b.symptoms),
                topMoods: toTopList(b.moods),
            };
        })
        .filter(Boolean);
}

function parseJsonObjectSafe(raw) {
    if (!raw) return {};
    if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (_) {
            return {};
        }
    }
    return {};
}

function parseJsonArraySafe(raw) {
    if (Array.isArray(raw)) return raw.map(v => String(v).trim()).filter(Boolean);
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.map(v => String(v).trim()).filter(Boolean) : [];
        } catch (_) {
            return [];
        }
    }
    return [];
}

function resolveIntimacyActivity(log) {
    const details = parseJsonObjectSafe(log?.intimacy_details ?? log?.intimacyDetails);
    const act = details.activity || log?.intimacy || null;
    if (!act || act === 'none' || act === 'false') return null;
    return String(act).trim();
}

/**
 * Summarize intimacy & safety analytics across the active cycle and last 90 days.
 */
function computeIntimacyAnalytics(logs = [], activeStartYmd = null, fertileStart = 9, fertileEnd = 15) {
    let cycleTotal = 0;
    let last90DaysTotal = 0;
    let protectedCount = 0;
    let unprotectedCount = 0;
    let withdrawalCount = 0;
    let fertileWindowCount = 0;
    let highLibidoDays = 0;
    let painDuringSexCount = 0;
    let lastIntimacyDate = null;

    const sorted = [...logs]
        .filter(l => normalizeYMD(l.log_date ?? l.logDate))
        .sort((a, b) => diffDaysYMD(normalizeYMD(a.log_date ?? a.logDate), normalizeYMD(b.log_date ?? b.logDate)));

    for (const log of sorted) {
        const logYmd = normalizeYMD(log.log_date ?? log.logDate);
        const details = parseJsonObjectSafe(log.intimacy_details ?? log.intimacyDetails);
        const activity = resolveIntimacyActivity(log);

        if (details.libido === 'high') highLibidoDays += 1;
        if (details.painDuringSex === true) painDuringSexCount += 1;
        if (!activity) continue;

        last90DaysTotal += 1;
        if (!lastIntimacyDate) lastIntimacyDate = logYmd;
        if (activity === 'protected') protectedCount += 1;
        else if (activity === 'unprotected') unprotectedCount += 1;
        else if (activity === 'withdrawal') withdrawalCount += 1;

        if (activeStartYmd) {
            const dayDiff = diffDaysYMD(activeStartYmd, logYmd);
            if (dayDiff >= 0) {
                cycleTotal += 1;
                const cycleDay = dayDiff + 1;
                if (cycleDay >= fertileStart && cycleDay <= fertileEnd) {
                    fertileWindowCount += 1;
                }
            }
        }
    }

    return {
        cycleTotal,
        last90DaysTotal,
        protectedCount,
        unprotectedCount,
        withdrawalCount,
        fertileWindowCount,
        highLibidoDays,
        painDuringSexCount,
        lastIntimacyDate,
    };
}

/**
 * Generate ACOG/FIGO-aligned clinical alerts from recent logs (strictly female owner-only).
 */
function buildClinicalAlerts(recentLogs = [], _statusData = {}, _lastPeriodYmd = null, todayYmd = getLocalTodayYMD(420)) {
    void _statusData;
    void _lastPeriodYmd;
    const alerts = [];
    const logs = [...recentLogs]
        .filter(l => normalizeYMD(l.log_date ?? l.logDate))
        .sort((a, b) => diffDaysYMD(normalizeYMD(a.log_date ?? a.logDate), normalizeYMD(b.log_date ?? b.logDate)));

    const pillIssueLog = logs.find(l => {
        const diff = diffDaysYMD(normalizeYMD(l.log_date ?? l.logDate), todayYmd);
        const st = l.pill_status ?? l.pillStatus;
        return diff >= 0 && diff <= 3 && (st === 'missed' || st === 'late');
    });
    if (pillIssueLog) {
        const isMissed = (pillIssueLog.pill_status ?? pillIssueLog.pillStatus) === 'missed';
        alerts.push({
            id: `pill_${pillIssueLog.log_date ?? pillIssueLog.logDate}`,
            kind: 'missed_pill',
            severity: isMissed ? 'warning' : 'info',
            title: isMissed ? 'Hướng dẫn xử lý khi quên 1 viên thuốc' : 'Ghi nhận uống thuốc trễ giờ',
            message: isMissed
                ? 'Theo khuyến cáo ACOG: hãy uống ngay viên đã quên càng sớm càng tốt và tiếp tục viên hôm nay đúng giờ. Nếu quên >= 2 viên liên tiếp, dùng thêm bao cao su trong 7 ngày tới.'
                : 'Nếu trễ dưới 12 giờ (thuốc kết hợp) hiệu quả thường vẫn giữ nguyên; với viên chỉ chứa progestin, hãy kiểm tra mốc 3 giờ và ưu tiên bảo vệ phụ nếu vượt quá.',
            actionHint: 'Mở nhật ký thuốc',
        });
    }

    const hasRecentAntibiotic = logs.some(l => {
        const diff = diffDaysYMD(normalizeYMD(l.log_date ?? l.logDate), todayYmd);
        if (diff < 0 || diff > 7) return false;
        const supps = parseJsonArraySafe(l.supplements);
        return supps.includes('Kháng sinh');
    });
    const usesOralPill = logs.some(l => {
        const diff = diffDaysYMD(normalizeYMD(l.log_date ?? l.logDate), todayYmd);
        if (diff < 0 || diff > 14) return false;
        const details = parseJsonObjectSafe(l.intimacy_details ?? l.intimacyDetails);
        return l.contraceptive === 'pill' || details.protectionMethod === 'pill' || Boolean(l.pill_status ?? l.pillStatus);
    });
    if (hasRecentAntibiotic && usesOralPill) {
        alerts.push({
            id: 'antibiotic_pill_interaction',
            kind: 'antibiotic_pill_interaction',
            severity: 'warning',
            title: 'Lưu ý tương tác Kháng sinh & Thuốc tránh thai',
            message: 'Một số kháng sinh (đặc biệt nhóm rifampin) hoặc tình trạng tiêu chảy/nôn khi dùng thuốc có thể làm giảm hấp thu thuốc tránh thai. Hãy hỏi bác sĩ hoặc dùng thêm bao cao su trong đợt thuốc này.',
            actionHint: 'Dùng thêm bảo vệ',
        });
    }

    const abnormalDischargeLog = logs.find(l => {
        const diff = diffDaysYMD(normalizeYMD(l.log_date ?? l.logDate), todayYmd);
        if (diff < 0 || diff > 7) return false;
        const dd = parseJsonObjectSafe(l.discharge_details ?? l.dischargeDetails);
        const type = dd.type || l.cervical_mucus;
        return type === 'clumpy_white' || type === 'gray_odorous' || dd.abnormal === true;
    });
    if (abnormalDischargeLog) {
        const dd = parseJsonObjectSafe(abnormalDischargeLog.discharge_details ?? abnormalDischargeLog.dischargeDetails);
        const type = dd.type || abnormalDischargeLog.cervical_mucus;
        alerts.push({
            id: `discharge_${abnormalDischargeLog.log_date ?? abnormalDischargeLog.logDate}`,
            kind: 'abnormal_discharge',
            severity: 'warning',
            title: type === 'clumpy_white'
                ? 'Theo dõi dấu hiệu nấm âm đạo (Candida)'
                : 'Theo dõi dịch âm đạo bất thường',
            message: type === 'clumpy_white'
                ? 'Dịch vón cục trắng như bã đậu (nhất là khi kèm ngứa/rát) thường gợi ý nấm men. Giữ vùng kín khô thoáng, tránh thụt rửa và khám phụ khoa sớm.'
                : 'Dịch màu xám hoặc có mùi lạ có thể liên quan mất cân bằng hệ vi sinh (BV). Nên đi khám sớm để được kiểm tra đúng nguyên nhân.',
            actionHint: 'Xem hướng dẫn chăm sóc',
        });
    }

    const dyspareuniaCount = logs.filter(l => {
        const diff = diffDaysYMD(normalizeYMD(l.log_date ?? l.logDate), todayYmd);
        if (diff < 0 || diff > 90) return false;
        const details = parseJsonObjectSafe(l.intimacy_details ?? l.intimacyDetails);
        return details.painDuringSex === true;
    }).length;
    if (dyspareuniaCount >= 2) {
        alerts.push({
            id: 'recurrent_dyspareunia',
            kind: 'recurrent_dyspareunia',
            severity: 'warning',
            title: 'Ghi nhận đau khi quan hệ lặp lại',
            message: `Bạn đã ghi nhận cảm giác đau khi quan hệ ${dyspareuniaCount} lần trong 90 ngày qua. Đau lặp lại có thể liên quan đến khô hạn, viêm nhẹ hoặc lạc nội mạc tử cung — hãy chia sẻ khi khám phụ khoa nhé.`,
            actionHint: 'Xuất hồ sơ khám',
        });
    }

    const positiveHcg = logs.find(l => {
        const diff = diffDaysYMD(normalizeYMD(l.log_date ?? l.logDate), todayYmd);
        const hcg = l.hcg_test ?? l.hcgTest;
        return diff >= 0 && diff <= 14 && (hcg === 'positive' || hcg === 'faint_positive');
    });
    if (positiveHcg) {
        const hcg = positiveHcg.hcg_test ?? positiveHcg.hcgTest;
        alerts.push({
            id: `hcg_${positiveHcg.log_date ?? positiveHcg.logDate}`,
            kind: 'hcg_positive',
            severity: hcg === 'positive' ? 'info' : 'warning',
            title: hcg === 'positive' ? 'Ghi nhận que thử thai Dương tính' : 'Ghi nhận que thử thai Vạch mờ',
            message: hcg === 'positive'
                ? 'Chúc bạn bình tĩnh và đặt lịch khám sản phụ khoa để siêu âm xác nhận vị trí túi thai và bổ sung Axit Folic kịp thời nhé.'
                : 'Vạch mờ có thể do nồng độ hCG còn thấp hoặc đọc sai thời điểm. Nên thử lại sau 48 giờ bằng nước tiểu đầu tiên buổi sáng để chắc chắn hơn.',
            actionHint: 'Xem hướng dẫn thai kỳ',
        });
    }

    const severeBleedOrPainLog = logs.find(l => {
        const diff = diffDaysYMD(normalizeYMD(l.log_date ?? l.logDate), todayYmd);
        if (diff < 0 || diff > 7) return false;
        const fl = parseInt(l.flow_level ?? l.flowLevel ?? 0, 10) || 0;
        const pl = parseInt(l.pain_level ?? l.painLevel ?? 0, 10) || 0;
        const fc = l.flow_color ?? l.flowColor;
        return (fl >= 4 && fc === 'clots') || pl >= 4;
    });
    if (severeBleedOrPainLog) {
        const fl = parseInt(severeBleedOrPainLog.flow_level ?? severeBleedOrPainLog.flowLevel ?? 0, 10) || 0;
        const fc = severeBleedOrPainLog.flow_color ?? severeBleedOrPainLog.flowColor;
        const isHeavyClots = fl >= 4 && fc === 'clots';
        alerts.push({
            id: `redflag_${severeBleedOrPainLog.log_date ?? severeBleedOrPainLog.logDate}`,
            kind: 'severe_bleeding_pain',
            severity: 'warning',
            title: isHeavyClots ? 'Lưu ý ra máu nhiều kèm cục máu' : 'Theo dõi cơn đau bụng kinh mức cao',
            message: isHeavyClots
                ? 'Theo khuyến cáo ACOG: nếu phải thay băng mỗi giờ trong >= 2 giờ liên tiếp, kèm choáng váng hoặc cục máu lớn, bạn nên đi khám sản phụ khoa sớm.'
                : 'Đau mức 4/4 ảnh hưởng sinh hoạt không phải điều bạn buộc phải chịu đựng. Hãy nghỉ ngơi, chườm ấm và thăm khám phụ khoa nếu đau dữ dội kéo dài.',
            actionHint: 'Xem lưu ý y khoa',
        });
    }

    return alerts;
}

/**
 * Build chronological BBT series (up to 30 recent measurements) separating fever (> 37.5°C).
 */
function buildBbtSeries(logs = [], lastPeriodYmd = null) {
    return [...logs]
        .map(l => ({
            date: normalizeYMD(l.log_date ?? l.logDate),
            temp: parseFloat(l.temperature),
        }))
        .filter(item => item.date && Number.isFinite(item.temp) && item.temp >= 35.0 && item.temp <= 41.0)
        .sort((a, b) => diffDaysYMD(b.date, a.date))
        .slice(-30)
        .map(item => {
            const cycleDay = lastPeriodYmd ? diffDaysYMD(lastPeriodYmd, item.date) + 1 : null;
            return {
                date: item.date,
                cycleDay: cycleDay && cycleDay > 0 && cycleDay <= 60 ? cycleDay : null,
                temp: Number(item.temp.toFixed(2)),
                isFever: item.temp > 37.5,
            };
        });
}

/**
 * Build up to 6 recent cycles broken down into Flo-style phase segments + intimacy density.
 */
function buildCycleComparison(cycles = [], logs = [], avgLen = 28, avgDur = 5, hormonalContraception = false, lutealLength = 14) {
    const validCycles = [...cycles]
        .filter(c => normalizeYMD(c.start_date ?? c.startDate))
        .sort((a, b) => diffDaysYMD(normalizeYMD(b.start_date ?? b.startDate), normalizeYMD(a.start_date ?? a.startDate)));

    const recent = validCycles.slice(-6);
    const intimateDates = logs
        .filter(l => Boolean(resolveIntimacyActivity(l)))
        .map(l => normalizeYMD(l.log_date ?? l.logDate))
        .filter(Boolean);
    const safeLuteal = clampInt(lutealLength, 10, 17, 14);

    return recent.map((c, idx) => {
        const startDate = normalizeYMD(c.start_date ?? c.startDate);
        const endDate = normalizeYMD(c.end_date ?? c.endDate);
        const nextC = recent[idx + 1];
        const nextStart = nextC ? normalizeYMD(nextC.start_date ?? nextC.startDate) : null;

        const cycleLength = clampInt(c.cycle_length ?? c.cycleLength ?? avgLen, 18, 60, avgLen || 28);
        const periodDuration = clampInt(
            endDate ? diffDaysYMD(startDate, endDate) + 1 : (c.period_duration ?? c.periodDuration ?? avgDur),
            2,
            10,
            avgDur || 5
        );
        const ovulationDay = hormonalContraception ? 0 : Math.max(periodDuration + 2, cycleLength - safeLuteal);
        const fertileStart = hormonalContraception ? 0 : Math.max(periodDuration + 1, ovulationDay - 5);
        const fertileEnd = hormonalContraception ? 0 : Math.min(cycleLength - 1, ovulationDay + 1);

        const windowEnd = nextStart ? addDaysYMD(nextStart, -1) : addDaysYMD(startDate, cycleLength - 1);
        const intimacyCount = intimateDates.filter(d => diffDaysYMD(startDate, d) >= 0 && diffDaysYMD(d, windowEnd) >= 0).length;

        return {
            id: String(c.id || startDate),
            startDate,
            endDate,
            cycleLength,
            periodDuration,
            ovulationDay,
            fertileStart,
            fertileEnd,
            intimacyCount,
        };
    });
}

/**
 * Enforce female privacy preferences on period status payload before returning or broadcasting.
 */
function scrubCycleStatsForViewer(stats, { stripAssessment = false } = {}) {
    if (!stats || typeof stats !== 'object') return null;
    return {
        hasHistory: Boolean(stats.hasHistory),
        avgCycleLength: stats.avgCycleLength ?? 28,
        avgPeriodDuration: stats.avgPeriodDuration ?? 5,
        regularity: stripAssessment ? 'regular' : (stats.regularity || 'regular'),
        regularityLabel: stripAssessment ? 'Đang theo dõi chu kỳ' : (stats.regularityLabel || ''),
        shortestCycle: stats.shortestCycle ?? 28,
        longestCycle: stats.longestCycle ?? 28,
        stdDev: stripAssessment ? 0 : (stats.stdDev ?? 0),
        totalCyclesRecorded: stats.totalCyclesRecorded ?? 0,
        cycles: Array.isArray(stats.cycles)
            ? stats.cycles.map((c) => ({
                id: c.id,
                cycle_number: c.cycle_number ?? c.cycleNumber ?? 1,
                start_date: c.start_date ?? c.startDate,
                end_date: c.end_date ?? c.endDate ?? null,
                cycle_length: c.cycle_length ?? c.cycleLength ?? null,
                period_duration: c.period_duration ?? c.periodDuration ?? null,
                notes: '',
            }))
            : [],
        medicalAssessment: stripAssessment ? null : (stats.medicalAssessment || null),
    };
}

function filterPeriodResponseForViewer(payload, { isOwner, shareLevel = 'gentle', hiddenForRoom = false } = {}) {
    if (isOwner) {
        return { ...payload, isHiddenPrivate: false };
    }

    if (shareLevel === 'private' || hiddenForRoom === true) {
        const sanitizedSos = payload.activeSos
            ? {
                id: payload.activeSos.id || '',
                eventType: 'sos',
                senderId: payload.activeSos.senderId || null,
                senderName: payload.activeSos.senderName || 'Người thương',
                symptom: null,
                message: payload.activeSos.message || '',
                createdAt: payload.activeSos.createdAt || null,
            }
            : null;
        return {
            configured: Boolean(payload.configured),
            isHiddenPrivate: true,
            shareLevel: 'private',
            hiddenForRoom: true,
            isCurrentUserFemale: false,
            femaleUserId: payload.femaleUserId || null,
            phase: 'hidden',
            phaseName: 'Chế độ Riêng tư',
            status: 'private',
            pregnancyPending: false,
            advice: 'Người ấy đang bật chế độ Riêng tư cho mục Chu kỳ. Bạn vẫn có thể gửi lời hỏi thăm dịu dàng bất cứ lúc nào nhé.',
            adviceForPartner: 'Người ấy đang bật chế độ Riêng tư cho mục Chu kỳ. Bạn vẫn có thể gửi lời hỏi thăm dịu dàng bất cứ lúc nào nhé.',
            activeSos: sanitizedSos,
            latestCareEvent: payload.latestCareEvent || null,
            careTimeline: [],
            reminders: {
                enabled: false,
                partnerBefore: false,
                discreetMode: false,
                partnerDiscreetMode: Boolean(payload.reminders?.partnerDiscreetMode),
            },
        };
    }

    if (shareLevel === 'gentle') {
        // Explicit allowlist + neutralization of hormonal contraception, biomarkers, snooze & clinical details
        const rawPhase = payload.phase || 'follicular';
        const hideOvulationPhase = Boolean(payload.hormonalContraception || payload.pregnancyPending);
        const safePhase = (rawPhase === 'pregnancy_pending' || (hideOvulationPhase && rawPhase === 'ovulation'))
            ? 'follicular'
            : (['menstrual', 'follicular', 'ovulation', 'luteal', 'late'].includes(rawPhase) ? rawPhase : 'follicular');
        const rawStatus = payload.status || 'normal';
        const safeStatus = (rawStatus === 'snoozed_waiting' || rawStatus === 'in_expected_window')
            ? 'pms'
            : (rawStatus === 'pregnancy_pending' || (hideOvulationPhase && rawStatus === 'ovulation') ? 'normal' : rawStatus);
        const safePhaseName = safePhase === 'menstrual'
            ? 'Giai đoạn nhạy cảm'
            : (safePhase === 'ovulation'
                ? 'Giai đoạn rạng rỡ'
                : (safePhase === 'late'
                    ? 'Đang chờ kỳ mới'
                    : (safeStatus === 'pms' ? 'Sắp tới kỳ' : 'Nhịp nhẹ nhàng')));
        const safePartnerAdvice = payload.pregnancyPending
            ? 'Năng lượng của người ấy cần sự êm dịu và quan tâm nhẹ nhàng mỗi ngày.'
            : (payload.adviceForPartner || 'Quan tâm nhẹ nhàng và lắng nghe người thương hôm nay nhé.');

        const neutralTimeline = Array.isArray(payload.dayTimeline)
            ? payload.dayTimeline.map((entry) => {
                const ep = entry.phase === 'menstrual'
                    ? 'menstrual'
                    : (entry.phase === 'late' ? 'late' : (entry.phase === 'luteal' ? 'luteal' : 'follicular'));
                return {
                    date: entry.date,
                    cycleDay: entry.cycleDay,
                    phase: ep,
                    phaseName: ep === 'menstrual' ? 'Ngày hành kinh' : (ep === 'luteal' ? 'Pha hoàng thể' : 'Pha ổn định'),
                    statusText: ep === 'menstrual' ? 'Giai đoạn nhạy cảm' : 'Nhịp chu kỳ',
                    fertilityLabel: 'Chế độ Nhẹ nhàng',
                    fertilityChancePercent: 0,
                    isPredicted: Boolean(entry.isPredicted),
                    isInPredictionWindow: Boolean(entry.isInPredictionWindow),
                    hasFlow: Boolean(entry.hasFlow && !entry.isMidcycleFlow),
                    isMidcycleFlow: false,
                    isCycleStart: Boolean(entry.isCycleStart),
                    isCycleEnd: Boolean(entry.isCycleEnd),
                    hasIntimacy: false,
                    isRiskyIntimacy: false,
                };
            })
            : [];

        const neutralForecast = buildPartnerCareForecast({
            statusData: {
                phase: safePhase,
                status: safeStatus,
                daysUntilNext: payload.daysUntilNext ?? 99,
            },
            symptomPatterns: [],
            shareLevel: 'gentle',
        });

        return {
            configured: Boolean(payload.configured),
            isHiddenPrivate: false,
            asOfDate: payload.asOfDate || null,
            lastPeriodDate: payload.lastPeriodDate || null,
            nextPeriodDate: payload.pregnancyPending ? null : (payload.nextPeriodDate || null),
            ovulationDate: null,
            cycleLength: payload.cycleLength ?? 28,
            periodDuration: payload.periodDuration ?? 5,
            settingsCycleLength: payload.settingsCycleLength ?? 28,
            settingsPeriodDuration: payload.settingsPeriodDuration ?? 5,
            currentCycleDay: payload.currentCycleDay ?? 1,
            daysUntilNext: payload.daysUntilNext ?? 0,
            daysLate: safeStatus === 'late' ? (payload.daysLate ?? 0) : 0,
            ovulationDay: 0,
            fertileWindowStart: 0,
            fertileWindowEnd: 0,
            phase: safePhase,
            phaseName: safePhaseName,
            phaseEmoji: '',
            status: safeStatus,
            title: safePhaseName,
            advice: safePartnerAdvice,
            adviceForPartner: safePartnerAdvice,
            adviceForSelf: null,
            energyScore: payload.energyScore ?? 70,
            fertility: 'low',
            fertilityLabel: 'Chế độ Nhẹ nhàng',
            fertilityChancePercent: 0,
            estrogenLevel: 'Ổn định',
            progesteroneLevel: 'Ổn định',
            isPeriodToday: safePhase === 'menstrual' && Boolean(payload.isPeriodToday),
            isCurrentUserFemale: false,
            femaleUserId: payload.femaleUserId || null,
            shareLevel: 'gentle',
            shareIntimacyWithPartner: false,
            hiddenForRoom: false,
            trackingGoal: 'health',
            hormonalContraception: false,
            pregnancyPending: false,
            isIrregular: false,
            lateSnoozeUntil: null,
            snoozedUntil: null,
            lastPromptDismissedDate: null,
            emergencyAlert: null,
            emergencyPillNotice: null,
            pregnancyRiskAlert: null,
            clinicalAlerts: [],
            intimacyAnalytics: null,
            bbtSeries: [],
            biomarkerNote: null,
            bbtShiftDetected: false,
            ovulationConfirmedByBiomarker: false,
            symptomPatterns: [],
            pendingFlowConfirmations: [],
            notes: '',
            cycleStats: scrubCycleStatsForViewer(payload.cycleStats, { stripAssessment: true }),
            predictionMeta: payload.predictionMeta
                ? {
                    windowStart: payload.pregnancyPending ? null : (payload.predictionMeta.windowStart || null),
                    windowEnd: payload.pregnancyPending ? null : (payload.predictionMeta.windowEnd || null),
                    windowRadiusDays: payload.predictionMeta.windowRadiusDays ?? 2,
                    confidenceScore: payload.predictionMeta.confidenceScore ?? 70,
                    confidenceLabel: payload.predictionMeta.confidenceLabel || '',
                    isIrregular: false,
                    hormonalContraception: false,
                    reasons: [],
                }
                : null,
            dayTimeline: neutralTimeline,
            cycleComparison: [],
            partnerCareForecast: neutralForecast,
            activeSos: payload.activeSos || null,
            latestCareEvent: payload.latestCareEvent || null,
            careTimeline: Array.isArray(payload.careTimeline) ? payload.careTimeline : [],
            reminders: {
                enabled: Boolean(payload.reminders?.enabled),
                partnerBefore: Boolean(payload.reminders?.partnerBefore),
                hour: payload.reminders?.hour ?? 9,
                daysBefore: payload.reminders?.daysBefore ?? 2,
                ovulation: false,
                late: false,
                pillEnabled: false,
                pillTime: '21:00',
                discreetMode: false,
                partnerDiscreetMode: Boolean(payload.reminders?.partnerDiscreetMode),
            },
            partnerLocalRemindersValidUntil: payload.partnerLocalRemindersValidUntil || null,
        };
    }

    const detailedClone = { ...payload, isHiddenPrivate: false };
    detailedClone.adviceForSelf = null;
    detailedClone.advice = payload.adviceForPartner || payload.advice;
    detailedClone.emergencyAlert = null;
    detailedClone.emergencyPillNotice = null;
    detailedClone.pregnancyRiskAlert = null;
    detailedClone.clinicalAlerts = [];
    detailedClone.intimacyAnalytics = null;
    detailedClone.bbtSeries = [];
    detailedClone.pendingFlowConfirmations = [];
    detailedClone.notes = '';
    detailedClone.cycleStats = scrubCycleStatsForViewer(payload.cycleStats, { stripAssessment: false });
    if (Array.isArray(detailedClone.dayTimeline)) {
        const allowIntimacy = Boolean(payload.shareIntimacyWithPartner);
        detailedClone.dayTimeline = detailedClone.dayTimeline.map((entry) => ({
            ...entry,
            hasIntimacy: allowIntimacy ? Boolean(entry.hasIntimacy) : false,
            isRiskyIntimacy: false,
            isMidcycleFlow: false,
        }));
    }
    if (Array.isArray(detailedClone.cycleComparison)) {
        detailedClone.cycleComparison = detailedClone.cycleComparison.map((item) => {
            const copy = { ...item };
            delete copy.intimacyCount;
            return copy;
        });
    }
    if (detailedClone.reminders) {
        detailedClone.reminders = {
            ...detailedClone.reminders,
            pillEnabled: false,
            discreetMode: false,
            partnerDiscreetMode: Boolean(detailedClone.reminders.partnerDiscreetMode),
        };
    }
    return detailedClone;
}

/**
 * Calculates current period status and medical 4-phase biorhythm predictions based on cycle data.
 * Uses local timezone YMD arithmetic (zero UTC day-shift bugs) and supports Dynamic Luteal Shift.
 */
function calculatePeriodStatus(lastPeriodDateStr, cycleLength = 28, periodDuration = 5, options = {}) {
    const lastPeriodDateFormatted = normalizeYMD(lastPeriodDateStr);
    const todayYmd = options.todayYmd || getLocalTodayYMD(options.tzOffsetMinutes ?? 420);
    const lutealLength = clampInt(options.lutealLength, 10, 18, 14);
    const trackingGoal = ['health', 'avoid_pregnancy', 'conceive'].includes(options.trackingGoal)
        ? options.trackingGoal
        : 'health';
    const hormonalContraception = Boolean(options.hormonalContraception);

    const daysSinceLast = diffDaysYMD(lastPeriodDateFormatted, todayYmd);

    // Handle future date edge-case
    if (daysSinceLast < 0) {
        const daysAhead = Math.abs(daysSinceLast);
        return {
            configured: true,
            lastPeriodDate: lastPeriodDateFormatted,
            nextPeriodDate: lastPeriodDateFormatted,
            ovulationDate: null,
            cycleLength,
            periodDuration,
            currentCycleDay: 1,
            daysUntilNext: daysAhead,
            ovulationDay: hormonalContraception ? 0 : Math.max(periodDuration + 2, cycleLength - lutealLength),
            fertileWindowStart: hormonalContraception ? 0 : Math.max(periodDuration + 1, cycleLength - lutealLength - 5),
            fertileWindowEnd: hormonalContraception ? 0 : Math.min(cycleLength - 1, cycleLength - lutealLength + 1),
            phase: 'luteal',
            phaseName: hormonalContraception ? 'Sắp Tới Kỳ Nghỉ Thuốc' : 'Sắp Đến Kỳ',
            phaseEmoji: '',
            fertility: hormonalContraception ? 'suppressed' : 'very_low',
            fertilityLabel: hormonalContraception ? 'Đang dùng tránh thai nội tiết' : 'Rất Thấp (< 1%)',
            fertilityChancePercent: hormonalContraception ? 0 : 1,
            estrogenLevel: hormonalContraception ? 'Ổn định theo thuốc' : 'Mức đáy',
            progesteroneLevel: hormonalContraception ? 'Ổn định theo thuốc' : 'Mức đáy',
            estrogenScore: 0.25,
            progesteroneScore: 0.20,
            energyScore: 60,
            status: 'pms',
            isPeriodToday: false,
            isPmsToday: daysAhead <= 4,
            isOvulationToday: false,
            isDynamicShifted: false,
            daysLate: 0,
            trackingGoal,
            hormonalContraception,
            title: hormonalContraception ? 'Sắp Tới Kỳ Nghỉ Thuốc' : 'Sắp Đến Kỳ Kinh',
            advice: 'Bạn vừa đặt mốc kỳ sắp tới. Hãy giữ ấm cơ thể và nghỉ ngơi điều độ nhé.',
            adviceForSelf: 'Bạn vừa đặt mốc kỳ sắp tới. Hãy giữ ấm cơ thể và nghỉ ngơi điều độ nhé.',
            adviceForPartner: 'Người ấy vừa cập nhật lịch chu kỳ. Hãy quan tâm nhẹ nhàng và chuẩn bị đồ ấm nhé.',
        };
    }

    let effectiveCycleLength = clampInt(cycleLength, 20, 45, 28);
    let ovulationDay = hormonalContraception ? 0 : Math.max(periodDuration + 2, effectiveCycleLength - lutealLength);
    let isDynamicShifted = false;

    const biomarkerOvulYmd = normalizeYMD(options.biomarkerOvulationYmd);
    if (biomarkerOvulYmd && !hormonalContraception) {
        const diffFromStart = diffDaysYMD(lastPeriodDateFormatted, biomarkerOvulYmd);
        if (diffFromStart >= periodDuration && diffFromStart <= effectiveCycleLength + 9) {
            const shiftedCycleLen = clampInt(diffFromStart + 1 + lutealLength, 21, 55, effectiveCycleLength);
            if (shiftedCycleLen !== effectiveCycleLength || diffFromStart + 1 !== ovulationDay) {
                isDynamicShifted = true;
            }
            ovulationDay = diffFromStart + 1;
            effectiveCycleLength = shiftedCycleLen;
        }
    }

    const fertileWindowStart = hormonalContraception ? 0 : Math.max(periodDuration + 1, ovulationDay - 5);
    const fertileWindowEnd = hormonalContraception ? 0 : Math.min(effectiveCycleLength - 1, ovulationDay + 1);

    const nextPeriodDateStr = addDaysYMD(lastPeriodDateFormatted, effectiveCycleLength);
    const ovulationDateStr = hormonalContraception ? null : addDaysYMD(lastPeriodDateFormatted, ovulationDay - 1);

    const todayPainLevel = clampInt(options.todayPainLevel, 0, 4, 0);
    const todaySymptoms = Array.isArray(options.todaySymptoms) ? options.todaySymptoms : [];
    const fatiguePenalty = (todayPainLevel * 6) +
        (todaySymptoms.some(s => String(s).toLowerCase().includes('mệt') || String(s).toLowerCase().includes('mất ngủ') || String(s).toLowerCase().includes('chóng')) ? 8 : 0);

    // CHECK FOR LATE / SNOOZED / IN-EXPECTED-WINDOW PERIOD
    if (daysSinceLast >= effectiveCycleLength) {
        const daysLate = daysSinceLast - effectiveCycleLength;
        const normalizedDay = daysSinceLast + 1;
        const stdDevVal = Number.isFinite(Number(options.stdDev)) ? Number(options.stdDev) : 0;
        const isIrregular = Boolean(options.isIrregular);
        const snoozeUntilYmd = normalizeYMD(options.lateSnoozeUntil);
        // Amendment #1: Direct YYYY-MM-DD comparison (zero diffDays sign ambiguity)
        const isSnoozed = Boolean(snoozeUntilYmd && todayYmd <= snoozeUntilYmd);
        const longLateCheckIn = daysLate >= 7;
        const isExpectedToday = daysLate === 0;
        const withinExpected = isExpectedToday || (daysLate > 0 && (
            isIrregular
                ? daysLate <= Math.max(4, Math.ceil(stdDevVal))
                : (stdDevVal >= 1.0 && daysLate <= Math.ceil(stdDevVal))
        ));
        const statusCode = isSnoozed
            ? 'snoozed_waiting'
            : (withinExpected ? 'in_expected_window' : 'late');
        const latePhaseLabel = hormonalContraception ? 'Quá Lịch Nghỉ Thuốc' : 'Chậm Kinh';
        return {
            configured: true,
            lastPeriodDate: lastPeriodDateFormatted,
            nextPeriodDate: nextPeriodDateStr,
            ovulationDate: ovulationDateStr,
            cycleLength: effectiveCycleLength,
            periodDuration,
            currentCycleDay: normalizedDay,
            daysUntilNext: 0,
            ovulationDay,
            fertileWindowStart,
            fertileWindowEnd,
            phase: (isSnoozed || withinExpected) ? 'luteal' : 'late',
            phaseName: isSnoozed
                ? 'Đang chờ kỳ ghé'
                : (isExpectedToday
                    ? (hormonalContraception ? 'Dự Kiến Nghỉ Thuốc' : 'Dự Kiến Đến Kỳ')
                    : (withinExpected ? 'Trong khoảng dự kiến' : latePhaseLabel)),
            phaseEmoji: '',
            snoozedUntil: isSnoozed ? snoozeUntilYmd : null,
            longLateCheckIn,
            isIrregular,
            fertility: hormonalContraception ? 'suppressed' : 'low',
            fertilityLabel: hormonalContraception ? 'Đang dùng tránh thai nội tiết' : 'Thấp (Biến động)',
            fertilityChancePercent: hormonalContraception ? 0 : 3,
            estrogenLevel: hormonalContraception ? 'Ổn định theo thuốc' : 'Biến động',
            progesteroneLevel: hormonalContraception ? 'Ổn định theo thuốc' : 'Biến động',
            estrogenScore: 0.30,
            progesteroneScore: 0.45,
            energyScore: Math.max(20, 50 - fatiguePenalty),
            status: statusCode,
            isPeriodToday: false,
            isPmsToday: withinExpected,
            isOvulationToday: false,
            isDynamicShifted,
            daysLate,
            trackingGoal,
            hormonalContraception,
            title: isExpectedToday
                ? (hormonalContraception ? 'Dự Kiến Kỳ Nghỉ Thuốc Hôm Nay' : 'Dự Kiến Có Kinh Hôm Nay')
                : (withinExpected
                    ? `Trong khoảng dự kiến đến kỳ (+${daysLate} ngày)`
                    : `${latePhaseLabel} ${daysLate} Ngày`),
            advice: isExpectedToday
                ? 'Hôm nay là ngày dự kiến bắt đầu kỳ mới. Bạn hãy giữ ấm bụng, uống nước ấm và nghỉ ngơi dịu dàng nhé.'
                : (withinExpected
                    ? `Dựa trên biên độ dao động (±${stdDevVal.toFixed(1)} ngày) của các chu kỳ trước, hôm nay vẫn nằm trong khoảng dự kiến đến kỳ.`
                    : `Kỳ đã quá dự kiến ${daysLate} ngày. Bạn hãy nghỉ ngơi nhiều hơn, giữ tinh thần thư giãn và theo dõi thêm nhé.`),
            adviceForSelf: isExpectedToday
                ? 'Hôm nay là ngày dự kiến đến kỳ! Nếu đã bắt đầu có kinh, bạn chạm "Đánh dấu bắt đầu kỳ" để app đồng bộ lịch chuẩn nhé.'
                : (withinExpected
                    ? `Vẫn nằm trong độ lệch bình thường của bạn (±${stdDevVal.toFixed(1)} ngày). Khi bắt đầu có kinh, chạm đánh dấu ngày đầu kỳ nhé.`
                    : (hormonalContraception
                        ? `Đã quá ngày nghỉ thuốc dự kiến ${daysLate} ngày. Ra máu nghỉ thuốc đôi khi rất ít hoặc vắng mặt; nếu bạn từng quên viên thuốc trong vỉ vừa qua, hãy thử que HCG để an tâm nhé.`
                        : `Kỳ kinh đã trễ ${daysLate} ngày so với dự kiến. Thư giãn, ngủ đủ giấc; nếu có sinh hoạt không bảo vệ trong kỳ vừa qua thì cân nhắc thử que HCG buổi sáng nhé.`)),
            adviceForPartner: isExpectedToday
                ? 'Hôm nay là ngày dự kiến người ấy đến kỳ. Nhớ quan tâm nhẹ nhàng và chuẩn bị sẵn trà ấm nhé.'
                : (withinExpected
                    ? 'Hôm nay nằm trong khoảng dự kiến đến kỳ của người ấy. Quan tâm nhẹ nhàng và chuẩn bị sẵn trà ấm nhé.'
                    : `Kỳ của người ấy đang trễ ${daysLate} ngày. Ở bên động viên nhẹ nhàng, đừng để người thương bị căng thẳng nhé.`),
        };
    }

    const normalizedDay = daysSinceLast + 1;
    const daysUntilNext = effectiveCycleLength - normalizedDay + 1;

    let phase = 'luteal';
    let phaseName = 'Pha Hoàng Thể';
    let phaseEmoji = '🌙';
    let status = 'normal';
    let fertility = 'low';
    let fertilityLabel = 'Thấp (Vùng an toàn)';
    let fertilityChancePercent = 3;
    let estrogenLevel = 'Trung bình';
    let progesteroneLevel = 'Cao';
    let estrogenScore = 0.40;
    let progesteroneScore = 0.78;
    let energyScore = 65;
    let title = 'Pha Hoàng Thể (Thư Giãn & Ấm Áp) 🌙';
    let advice = 'Progesterone tăng giúp cơ thể ấm áp, thích không gian yên tĩnh và bình an.';
    let adviceForSelf = 'Cơ thể bạn đang cần sự êm dịu và giấc ngủ sâu hơn một chút. Hãy ưu tiên buổi tối thư giãn và nghỉ sớm nhé 🌙';
    let adviceForPartner = 'Progesterone tăng giúp người ấy thích không gian yên tĩnh, bình an. Rủ nhau xem phim cuộn chăn tại nhà là chuẩn bài nhất 🌙';
    let isPeriodToday = false;
    let isPmsToday = false;
    let isOvulationToday = false;

    if (normalizedDay <= periodDuration) {
        const flowProgress = periodDuration > 1 ? (normalizedDay - 1) / (periodDuration - 1) : 1;
        phase = 'menstrual';
        phaseName = hormonalContraception ? 'Kỳ Nghỉ Thuốc' : 'Pha Hành Kinh';
        phaseEmoji = '🍓';
        status = 'period';
        fertility = hormonalContraception ? 'suppressed' : 'very_low';
        fertilityLabel = hormonalContraception ? 'Đang dùng tránh thai nội tiết' : 'Rất Thấp (< 1% xác suất)';
        fertilityChancePercent = hormonalContraception ? 0 : 1;
        estrogenLevel = hormonalContraception ? 'Ổn định theo thuốc' : 'Mức đáy';
        progesteroneLevel = hormonalContraception ? 'Ổn định theo thuốc' : 'Mức đáy';
        estrogenScore = Number((0.12 + 0.10 * flowProgress).toFixed(2));
        progesteroneScore = Number((0.14 - 0.06 * flowProgress).toFixed(2));
        energyScore = 30 + Math.round(flowProgress * 12);
        isPeriodToday = true;
        title = hormonalContraception
            ? `Kỳ Nghỉ Thuốc (Ngày ${normalizedDay}/${periodDuration})`
            : `Pha Hành Kinh (Ngày ${normalizedDay}/${periodDuration}) 🍓`;
        advice = hormonalContraception
            ? 'Giai đoạn ra máu theo lịch dùng thuốc nội tiết. Giữ ấm bụng, uống đủ nước và nghỉ ngơi dịu dàng nhé.'
            : 'Estrogen & Progesterone ở mức thấp nhất. Dễ đau bụng dưới, mỏi lưng và mệt mỏi. Nhớ giữ ấm bụng, uống trà gừng ấm và nghỉ ngơi thật nhiều nhé!';
        adviceForSelf = hormonalContraception
            ? 'Bạn đang trong ngày ra máu nghỉ thuốc. Nhớ giữ ấm bụng và quay lại viên thuốc đầu vỉ mới đúng lịch nhé!'
            : 'Hôm nay là ngày cần được chiều chuộng nhất! Giữ ấm bụng bằng túi chườm 40°C, uống nước ấm, bổ sung sắt và cho phép bản thân nghỉ ngơi nhé 🍓';
        adviceForPartner = 'Người ấy đang trong ngày nhạy cảm, dễ mỏi mệt. Chủ động pha trà ấm, chuẩn bị túi chườm và ôm dỗ nhẹ nhàng nhé.';
    } else if (hormonalContraception) {
        if (daysUntilNext <= 4) {
            phase = 'luteal';
            phaseName = 'Sắp Tới Kỳ Nghỉ Thuốc';
            phaseEmoji = '🌙';
            status = 'pms';
            fertility = 'suppressed';
            fertilityLabel = 'Đang dùng tránh thai nội tiết';
            fertilityChancePercent = 0;
            estrogenLevel = 'Ổn định theo thuốc';
            progesteroneLevel = 'Ổn định theo thuốc';
            estrogenScore = 0.35;
            progesteroneScore = 0.48;
            energyScore = 54;
            isPmsToday = true;
            title = `Sắp Tới Kỳ Nghỉ Thuốc (Còn ${daysUntilNext} ngày)`;
            advice = 'Sắp bước vào tuần nghỉ thuốc hoặc cuối vỉ. Giữ nhịp sinh hoạt nhẹ nhàng và uống thuốc đúng giờ.';
            adviceForSelf = 'Còn vài ngày nữa tới kỳ nghỉ thuốc theo lịch. Duy trì uống thuốc đều giờ và ngủ sớm nhé!';
            adviceForPartner = 'Sắp tới ngày nhạy cảm của người ấy. Quan tâm nhẹ nhàng và chuẩn bị sẵn món ấm người ấy thích nhé.';
        } else {
            phase = 'follicular';
            phaseName = 'Chu Kỳ Dùng Thuốc Nội Tiết';
            phaseEmoji = '🌱';
            status = 'normal';
            fertility = 'suppressed';
            fertilityLabel = 'Đang dùng tránh thai nội tiết';
            fertilityChancePercent = 0;
            estrogenLevel = 'Ổn định theo thuốc';
            progesteroneLevel = 'Ổn định theo thuốc';
            estrogenScore = 0.45;
            progesteroneScore = 0.45;
            energyScore = 76;
            title = 'Chu Kỳ Dùng Thuốc Nội Tiết';
            advice = 'Nhịp nội tiết được duy trì ổn định, rụng trứng được ức chế khi sử dụng đều đặn đúng giờ.';
            adviceForSelf = 'Nhịp nội tiết đang ổn định nhờ biện pháp tránh thai nội tiết. Chỉ cần duy trì uống thuốc đúng giờ mỗi ngày và theo dõi thêm nếu có quên thuốc nhé.';
            adviceForPartner = 'Năng lượng của người ấy đang ổn định. Đây là thời điểm dễ chịu để cùng nhau lên kế hoạch hẹn hò hoặc thư giãn nhẹ nhàng.';
        }
    } else if (normalizedDay < fertileWindowStart) {
        const span = Math.max(1, fertileWindowStart - periodDuration - 1);
        const pos = Math.min(1, Math.max(0, (normalizedDay - periodDuration - 1) / span));
        phase = 'follicular';
        phaseName = 'Pha Nang Trứng';
        phaseEmoji = '🌱';
        status = 'follicular';
        fertility = 'low';
        fertilityLabel = 'Thấp (~4% xác suất)';
        fertilityChancePercent = 4;
        estrogenLevel = pos > 0.6 ? 'Đang tăng cao' : 'Tăng dần';
        progesteroneLevel = 'Thấp';
        estrogenScore = Number((0.35 + 0.40 * pos).toFixed(2));
        progesteroneScore = 0.14;
        energyScore = 76 + Math.round(pos * 14);
        title = 'Pha Nang Trứng (Tái Tạo Năng Lượng) 🌱';
        advice = 'Estrogen tăng mạnh giúp tinh thần phấn chấn và tràn đầy sức sống. Thời điểm lý tưởng để hẹn hò khám phá quán mới cùng nhau!';
        adviceForSelf = 'Năng lượng của bạn đang lên cao và da dẻ rạng rỡ! Rất hợp lên kèo đi dạo, chụp ảnh đẹp hoặc thử trải nghiệm mới cùng người ấy 🌱';
        adviceForPartner = 'Người ấy đang tràn đầy năng lượng và vui vẻ! Rủ đi hẹn hò quán mới, dạo phố hoặc workshop cuối tuần là hết ý 🌱';
    } else if (normalizedDay >= fertileWindowStart && normalizedDay <= fertileWindowEnd) {
        const wilcox = wilcoxFertilityForOffset(normalizedDay - ovulationDay);
        const isPostOvulation = normalizedDay > ovulationDay;
        isOvulationToday = (normalizedDay === ovulationDay);
        phase = isPostOvulation ? 'luteal' : 'ovulation';
        phaseName = isPostOvulation ? 'Hậu Rụng Trứng' : 'Cửa Sổ Rụng Trứng';
        phaseEmoji = isPostOvulation ? '🌙' : '🌟';
        status = isPostOvulation ? 'normal' : 'ovulation';

        fertility = wilcox.fertility;
        fertilityLabel = wilcox.fertilityLabel;
        fertilityChancePercent = wilcox.fertilityChancePercent;

        if (isOvulationToday) {
            title = 'Ngày Rụng Trứng Đỉnh Điểm 🌟';
            estrogenScore = 0.96;
            progesteroneScore = 0.32;
        } else if (normalizedDay === ovulationDay - 1) {
            title = 'Khả Năng Thụ Thai Rất Cao 🌟';
            estrogenScore = 0.92;
            progesteroneScore = 0.24;
        } else if (normalizedDay === ovulationDay - 2) {
            title = 'Khả Năng Thụ Thai Rất Cao 🌟';
            estrogenScore = 0.88;
            progesteroneScore = 0.22;
        } else if (normalizedDay === ovulationDay - 3) {
            title = 'Cửa Sổ Thụ Thai Cao 🌟';
            estrogenScore = 0.84;
            progesteroneScore = 0.20;
        } else if (isPostOvulation) {
            title = 'Hậu Rụng Trứng (Cơ hội thấp) 🌙';
            estrogenScore = 0.62;
            progesteroneScore = 0.52;
        } else {
            title = 'Cửa Sổ Rụng Trứng 🌟';
            estrogenScore = 0.76;
            progesteroneScore = 0.18;
        }

        estrogenLevel = isPostOvulation ? 'Giảm nhẹ sau đỉnh' : 'Cực đại (Peak)';
        progesteroneLevel = normalizedDay >= ovulationDay ? 'Bắt đầu tăng' : 'Thấp – tăng dần';
        energyScore = isPostOvulation ? 78 : 95;

        if (isPostOvulation) {
            adviceForSelf = 'Trứng đã rụng qua ~24h nên xác suất thụ thai giảm rất thấp (~2%). Tuy vậy hãy giữ thói quen bảo vệ nếu chưa có kế hoạch đón bé nhé 🌙';
            adviceForPartner = 'Sau ngày rụng trứng, năng lượng của người ấy dần dịu lại. Một buổi tối thư giãn nhẹ nhàng sẽ rất hợp tâm trạng 🌙';
        } else if (trackingGoal === 'avoid_pregnancy') {
            adviceForSelf = 'Bạn đang trong cửa sổ dễ thụ thai! Nếu chưa có kế hoạch đón bé, hãy ưu tiên sử dụng biện pháp bảo vệ an toàn suốt giai đoạn này nhé 🛡️';
            adviceForPartner = 'Người ấy đang ở cửa sổ dễ thụ thai. Nhớ chủ động chuẩn bị biện pháp bảo vệ an toàn và nhẹ nhàng chăm sóc nhé 🛡️';
        } else if (trackingGoal === 'conceive') {
            adviceForSelf = 'Thời điểm vàng để đón tin vui! Bạn có thể kết hợp đo thân nhiệt BBT sáng và theo dõi que LH để canh chuẩn giờ vàng 🌟';
            adviceForPartner = 'Đây là cửa sổ thụ thai thuận lợi nhất của chu kỳ. Dành thời gian thư giãn, ăn uống đủ chất và gần gũi ấm áp nhé 🌟';
        } else {
            adviceForSelf = 'Bạn đang ở đỉnh cao rạng rỡ và cuốn hút nhất chu kỳ ✨ Lưu ý: khả năng thụ thai đang cao, nhớ bảo vệ an toàn nếu chưa có kế hoạch nhé!';
            adviceForPartner = 'Người ấy đang rất tự tin và muốn được gần gũi. Nhớ tinh tế quan tâm và chủ động biện pháp bảo vệ an toàn nếu chưa có kế hoạch nhé 🌟';
        }
        advice = adviceForSelf;
    } else {
        const lutealTotal = Math.max(1, effectiveCycleLength - fertileWindowEnd);
        const lutealPos = Math.min(1, Math.max(0, (normalizedDay - fertileWindowEnd) / lutealTotal));
        if (daysUntilNext <= 4) {
            phase = 'luteal';
            phaseName = 'Pha Hoàng Thể (PMS)';
            phaseEmoji = '⚠️';
            status = 'pms';
            fertility = 'very_low';
            fertilityLabel = 'Rất Thấp (< 1% an toàn)';
            fertilityChancePercent = 1;
            estrogenLevel = 'Giảm dần';
            progesteroneLevel = 'Giảm nhanh trước kỳ';
            estrogenScore = Number((0.42 - 0.22 * lutealPos).toFixed(2));
            progesteroneScore = Number((0.68 - 0.42 * lutealPos).toFixed(2));
            energyScore = 45;
            isPmsToday = true;
            title = `Giai Đoạn PMS (Còn ${daysUntilNext} ngày đến kỳ) ⚠️`;
            advice = 'Giai đoạn tiền kinh nguyệt (PMS): hormone giảm nhanh khiến cơ thể dễ nhạy cảm, mỏi mệt và thèm ngọt.';
            adviceForSelf = 'Hormone đang giảm trước kỳ nên bạn dễ nhạy cảm, mỏi lưng hoặc thèm đồ ngọt — hoàn toàn bình thường thôi! Đừng ngại nhắn người ấy dỗ dành nhé 💕';
            adviceForPartner = 'Giai đoạn tiền kinh nguyệt (PMS): người ấy dễ mỏi mệt, nhạy cảm và thèm đồ ngọt hơn bình thường. Kiên nhẫn lắng nghe và mua món ruột nhé 🧋';
        } else {
            const peakProg = Math.sin(Math.min(1, lutealPos / 0.85) * Math.PI * 0.75);
            phase = 'luteal';
            phaseName = 'Pha Hoàng Thể';
            phaseEmoji = '🌙';
            status = 'normal';
            fertility = 'low';
            fertilityLabel = 'Thấp (Vùng an toàn)';
            fertilityChancePercent = 3;
            estrogenLevel = 'Trung bình';
            progesteroneLevel = 'Đỉnh cao';
            estrogenScore = Number((0.45 + 0.12 * peakProg).toFixed(2));
            progesteroneScore = Number((0.62 + 0.30 * peakProg).toFixed(2));
            energyScore = 66;
            title = 'Pha Hoàng Thể (Thư Giãn & Ấm Áp) 🌙';
            advice = 'Progesterone tăng giúp cơ thể ấm áp, thích không gian yên tĩnh và bình an.';
            adviceForSelf = 'Cơ thể đang ở nhịp êm dịu, dễ thèm giấc ngủ ngon. Tự thưởng một tối skincare, uống trà ấm và tránh thức khuya nhé 🌙';
            adviceForPartner = 'Progesterone giúp người ấy thích không gian ấm cúng, yên tĩnh. Một buổi tối xem phim ăn vặt nhẹ nhàng sẽ ghi điểm tuyệt đối 🌙';
        }
    }

    energyScore = Math.max(20, Math.min(100, energyScore - fatiguePenalty));

    return {
        configured: true,
        lastPeriodDate: lastPeriodDateFormatted,
        nextPeriodDate: nextPeriodDateStr,
        ovulationDate: ovulationDateStr,
        cycleLength: effectiveCycleLength,
        periodDuration,
        currentCycleDay: normalizedDay,
        daysUntilNext,
        ovulationDay,
        fertileWindowStart,
        fertileWindowEnd,
        phase,
        phaseName,
        phaseEmoji,
        fertility,
        fertilityLabel,
        fertilityChancePercent,
        estrogenLevel,
        progesteroneLevel,
        estrogenScore,
        progesteroneScore,
        energyScore,
        status,
        isPeriodToday,
        isPmsToday,
        isOvulationToday,
        isDynamicShifted,
        daysLate: 0,
        trackingGoal,
        hormonalContraception,
        title,
        advice,
        adviceForSelf,
        adviceForPartner,
    };
}

/**
 * Shared engine computation used by both GET /couple/period and Cron Reminders.
 */
async function buildPeriodSnapshot(pool, coupleRoomId, viewerUserId, tzOverride = null, todayYmdOverride = null, snapshotOpts = {}) {
    await ensurePeriodTables(pool);
    const forCron = Boolean(snapshotOpts?.forCron);

    const result = await pool.query(
        `SELECT last_period_date::text as last_period_date, cycle_length, period_duration, notes,
                female_user_id, share_level, hidden_for_room, tracking_goal, tz_offset_minutes,
                reminder_enabled, reminder_days_before, reminder_ovulation, reminder_late,
                reminder_partner_before, reminder_hour, pill_reminder_enabled, pill_reminder_time,
                luteal_length_override, share_intimacy_with_partner,
                is_irregular, late_snooze_until::text as late_snooze_until,
                last_prompt_dismissed_date::text as last_prompt_dismissed_date,
                hormonal_contraception, discreet_notifications,
                partner_discreet_notifications,
                local_reminders_valid_until, partner_local_reminders_valid_until,
                updated_at
         FROM couple_period_settings
         WHERE couple_room_id = $1`,
        [coupleRoomId]
    );

    const row = result.rows[0] || null;
    let femaleUserId = row?.female_user_id || null;
    if (!femaleUserId) {
        const femaleUserRes = await pool.query(
            `SELECT u.id FROM users u
             JOIN couple_rooms cr ON (u.id = cr.user_a_id OR u.id = cr.user_b_id)
             WHERE cr.id = $1 AND u.gender = 'female'
             ORDER BY (cr.user_a_id = u.id) DESC, u.created_at ASC
             LIMIT 1`,
            [coupleRoomId]
        );
        if (femaleUserRes.rows.length > 0) {
            femaleUserId = femaleUserRes.rows[0].id;
            await pool.query(
                `INSERT INTO couple_period_settings (couple_room_id, female_user_id, updated_at)
                 VALUES ($1, $2, NOW())
                 ON CONFLICT (couple_room_id)
                 DO UPDATE SET female_user_id = COALESCE(couple_period_settings.female_user_id, $2), updated_at = NOW()`,
                [coupleRoomId, femaleUserId]
            );
        }
    }

    let isCurrentUserFemale = null;
    if (femaleUserId) {
        isCurrentUserFemale = (femaleUserId === viewerUserId);
    } else if (viewerUserId) {
        const userGenderRes = await pool.query('SELECT gender FROM users WHERE id = $1', [viewerUserId]);
        if (userGenderRes.rows.length && userGenderRes.rows[0].gender) {
            isCurrentUserFemale = (userGenderRes.rows[0].gender === 'female');
        }
    }

    const shareLevel = row?.share_level || 'gentle';
    const hiddenForRoom = Boolean(row?.hidden_for_room);
    const hormonalContraception = Boolean(row?.hormonal_contraception);
    const rawTrackingGoal = row?.tracking_goal || 'health';
    const trackingGoal = (hormonalContraception && rawTrackingGoal === 'conceive') ? 'health' : rawTrackingGoal;
    const tzOffsetMinutes = tzOverride !== null
        ? clampInt(tzOverride, -720, 840, 420)
        : clampInt(row?.tz_offset_minutes, -720, 840, 420);
    const reminders = extractRemindersFromRow(row);
    const careLoop = forCron
        ? { activeSos: null, latestCareEvent: null, careTimeline: [] }
        : await loadRecentCareLoop(pool, coupleRoomId, femaleUserId);

    if (!row || !row.last_period_date) {
        const stats = forCron ? null : await computeCycleStats(pool, coupleRoomId, row?.cycle_length || 28, row?.period_duration || 5);
        const todayYmdUnconf = todayYmdOverride || getLocalTodayYMD(tzOffsetMinutes);
        return filterPeriodResponseForViewer({
            configured: false,
            asOfDate: todayYmdUnconf,
            message: 'Chưa thiết lập ngày chu kỳ',
            settingsCycleLength: row?.cycle_length || 28,
            settingsPeriodDuration: row?.period_duration || 5,
            isIrregular: Boolean(row?.is_irregular),
            hormonalContraception,
            pregnancyPending: false,
            lateSnoozeUntil: null,
            lastPromptDismissedDate: null,
            femaleUserId,
            isCurrentUserFemale,
            shareLevel,
            hiddenForRoom,
            trackingGoal,
            reminders,
            localRemindersValidUntil: row?.local_reminders_valid_until || null,
            partnerLocalRemindersValidUntil: row?.partner_local_reminders_valid_until || null,
            cycleStats: stats,
            symptomPatterns: [],
            dayTimeline: [],
            predictionMeta: null,
            pendingFlowConfirmations: [],
            partnerCareForecast: null,
            activeSos: careLoop.activeSos,
            latestCareEvent: careLoop.latestCareEvent,
            careTimeline: careLoop.careTimeline,
        }, { isOwner: isCurrentUserFemale === true, shareLevel, hiddenForRoom });
    }

    const cycleStats = await computeCycleStats(pool, coupleRoomId, row.cycle_length, row.period_duration);
    const effectiveCycleLength = cycleStats.hasHistory ? cycleStats.avgCycleLength : row.cycle_length;
    let effectiveDuration = cycleStats.hasHistory ? cycleStats.avgPeriodDuration : row.period_duration;

    const activeCycleRes = await pool.query(
        `SELECT start_date::text as start_date, end_date::text as end_date,
                period_duration, end_source, duration_reliable
         FROM couple_period_cycles
         WHERE couple_room_id = $1
         ORDER BY start_date DESC LIMIT 1`,
        [coupleRoomId]
    );
    const latestCycle = activeCycleRes.rows[0];
    // Respect manually ended duration OR reliable inferred duration; NEVER let 1-day forgotten log override!
    if (
        latestCycle &&
        latestCycle.end_date &&
        (latestCycle.end_source === 'manual' || latestCycle.duration_reliable !== false) &&
        latestCycle.period_duration
    ) {
        effectiveDuration = clampInt(latestCycle.period_duration, 1, PERIOD_THRESHOLDS.MAX_PERIOD_DURATION, effectiveDuration);
    }

    const todayYmd = todayYmdOverride || getLocalTodayYMD(tzOffsetMinutes);
    const recentLogsRes = await pool.query(
        `SELECT log_date::text as log_date, flow_level, flow_intent, flow_source,
                pain_level, moods, symptoms,
                cervical_mucus, temperature, lh_test, intimacy, contraceptive, pain_meds, spotting,
                flow_color, intimacy_details, pill_status, discharge_details, hcg_test, digestion, supplements, lifestyle
         FROM couple_period_daily_logs
         WHERE couple_room_id = $1 AND log_date >= ($2::date - INTERVAL '180 days')
         ORDER BY log_date DESC`,
        [coupleRoomId, todayYmd]
    );
    const recentLogsAll = recentLogsRes.rows;
    const recent90Logs = recentLogsAll.filter(l => diffDaysYMD(l.log_date, todayYmd) <= 90);
    const recent30Logs = recent90Logs.filter(l => diffDaysYMD(l.log_date, todayYmd) <= 30 && diffDaysYMD(l.log_date, todayYmd) >= -1);
    const lastPeriodYmd = normalizeYMD(row.last_period_date);
    const activeCycleLogs = recentLogsAll.filter(
        l => diffDaysYMD(lastPeriodYmd, l.log_date) >= 0 && diffDaysYMD(l.log_date, todayYmd) >= -1
    );

    // Detect active positive HCG test in current cycle (without a newer confirmed menstrual flow)
    const positiveHcgLog = activeCycleLogs.find(l => l.hcg_test === 'positive');
    const hasNewerConfirmedFlow = positiveHcgLog
        ? activeCycleLogs.some(
            l =>
                (parseInt(l.flow_level ?? 0, 10) || 0) >= 2 &&
                l.flow_intent !== 'midcycle' &&
                diffDaysYMD(positiveHcgLog.log_date, l.log_date) > 0
        )
        : false;
    const pregnancyPending = Boolean(positiveHcgLog && !hasNewerConfirmedFlow);

    // Compute pending flow confirmations purely (without mutating DB on read!)
    const { pendingFlowConfirmations } = forCron
        ? { pendingFlowConfirmations: [] }
        : computeCyclesFromLogs({
            logs: recentLogsAll.filter(l => (parseInt(l.flow_level ?? 0, 10) || 0) > 0),
            existingCycles: cycleStats.cycles,
            todayYmd,
        });

    // Learn personal luteal length (filters out <10 or >17 outliers before averaging; needs >=3 samples)
    const lutealInfo = learnLutealLength({
        cycles: cycleStats.cycles,
        logs: recentLogsAll,
        override: row.luteal_length_override,
        detectBbtShiftFn: detectBbtShift,
    });

    // Detect biomarkers across the ENTIRE active cycle (not truncated at 30 days!), suppressed under hormonal contraception
    const bbtShift = (hormonalContraception || pregnancyPending)
        ? { detected: false, ovulationDate: null }
        : detectBbtShift(activeCycleLogs);
    const chosenLhSurge = (hormonalContraception || pregnancyPending)
        ? null
        : pickLhSurge(activeCycleLogs, lastPeriodYmd, todayYmd, bbtShift);

    let biomarkerOvulationYmd = null;
    if (!hormonalContraception && !pregnancyPending) {
        if (chosenLhSurge?.ovulationYmd) {
            biomarkerOvulationYmd = chosenLhSurge.ovulationYmd;
        } else if (bbtShift.detected && bbtShift.ovulationDate) {
            biomarkerOvulationYmd = bbtShift.ovulationDate;
        }
    }

    const todayLog = recent30Logs.find(l => l.log_date === todayYmd);
    const statusData = calculatePeriodStatus(
        lastPeriodYmd,
        effectiveCycleLength,
        effectiveDuration,
        {
            todayYmd,
            tzOffsetMinutes,
            lutealLength: lutealInfo.length,
            stdDev: cycleStats.stdDev || 0,
            isIrregular: Boolean(row?.is_irregular),
            lateSnoozeUntil: row?.late_snooze_until || null,
            biomarkerOvulationYmd,
            trackingGoal,
            hormonalContraception,
            todayPainLevel: todayLog?.pain_level ?? 0,
            todaySymptoms: Array.isArray(todayLog?.symptoms) ? todayLog.symptoms : [],
        }
    );

    const hadRecentMissedOrLatePill = recent30Logs.some((l) => {
        const d = diffDaysYMD(l.log_date, todayYmd);
        return d >= 0 && d <= 3 && (l.pill_status === 'missed' || l.pill_status === 'late');
    });

    const hasEcWithinWindow = (intimacyDateYmd) => activeCycleLogs.some((cLog) => {
        if (cLog.contraceptive !== 'emergency_pill_72h') return false;
        const delta = diffDaysYMD(intimacyDateYmd, cLog.log_date);
        return delta >= 0 && delta <= 3;
    });

    // 1. Emergency Contraceptive 72h Golden Window Check (strict fertile-window, next-day EC & hormonal-contraception aware!)
    let emergencyAlert = null;
    let emergencyPillNotice = null;
    for (const l of activeCycleLogs) {
        if (l.contraceptive === 'emergency_pill_72h' && !emergencyPillNotice) {
            emergencyPillNotice = 'Lưu ý y khoa: Bạn đã dùng viên tránh thai khẩn cấp trong chu kỳ này. Thuốc có thể gây ra máu ít hoặc khiến kỳ tới sớm/muộn 3–7 ngày.';
        }
    }
    if (!pregnancyPending && (!hormonalContraception || hadRecentMissedOrLatePill)) {
        for (const l of recent30Logs) {
            if (l.intimacy === 'unprotected' && !hasEcWithinWindow(l.log_date) && !emergencyAlert) {
                const diffDays = diffDaysYMD(l.log_date, todayYmd);
                if (diffDays >= 0 && diffDays <= 3) {
                    const cycleDayAtIntimacy = diffDaysYMD(lastPeriodYmd, l.log_date) + 1;
                    const inFertileRiskWindow = (hormonalContraception && hadRecentMissedOrLatePill) || (
                        !hormonalContraception &&
                        statusData.fertileWindowStart > 0 &&
                        statusData.fertileWindowEnd > 0 &&
                        cycleDayAtIntimacy >= (statusData.fertileWindowStart - 2) &&
                        cycleDayAtIntimacy <= (statusData.fertileWindowEnd + 1)
                    );
                    const hoursLeft = Math.max(1, (3 - diffDays) * 24);
                    if (inFertileRiskWindow) {
                        emergencyAlert = {
                            active: true,
                            intimacyDate: l.log_date,
                            hoursLeft,
                            inFertileWindow: true,
                            level: 'urgent',
                            title: `Khung giờ vàng tránh thai khẩn cấp (~còn ${hoursLeft}h)`,
                            message: hormonalContraception
                                ? `Ghi nhận quan hệ không bảo vệ ngày ${l.log_date} kèm quên/trễ thuốc tránh thai. Nếu chưa có kế hoạch đón bé, bạn nên tham khảo biện pháp khẩn cấp trước mốc 72h.`
                                : `Ghi nhận quan hệ không bảo vệ ngày ${l.log_date} (nằm gần cửa sổ thụ thai). Nếu chưa có kế hoạch đón bé, cân nhắc tham khảo biện pháp khẩn cấp trước mốc 72h nhé.`,
                        };
                    } else {
                        emergencyAlert = {
                            active: true,
                            intimacyDate: l.log_date,
                            hoursLeft,
                            inFertileWindow: false,
                            level: 'info',
                            title: 'Ghi nhận quan hệ ngoài cửa sổ thụ thai',
                            message: `Ngày ${l.log_date} nằm ngoài vùng rụng trứng ước tính (nguy cơ thấp theo lịch), tuy nhiên vẫn nên theo dõi chu kỳ đều đặn nếu chưa có kế hoạch nhé.`,
                        };
                    }
                }
            }
        }
    }

    // 2. Real-time Biomarker Ovulation, Fertility & Pregnancy-Pending Annotation
    let fusedStatus = { ...statusData, pregnancyPending };
    let biomarkerNote = null;
    let ovulationConfirmedByBiomarker = false;

    const latestLHWithin48h = recent30Logs.find(l => {
        const diffDays = diffDaysYMD(l.log_date, todayYmd);
        return (l.lh_test === 'positive' || l.lh_test === 'peak') && diffDays >= 0 && diffDays <= 2;
    });

    if (pregnancyPending) {
        fusedStatus = {
            ...fusedStatus,
            pregnancyPending: true,
            nextPeriodDate: null,
            ovulationDate: null,
            daysUntilNext: 0,
            daysLate: 0,
            ovulationDay: 0,
            fertileWindowStart: 0,
            fertileWindowEnd: 0,
            phase: 'pregnancy_pending',
            phaseName: 'Đang theo dõi thai kỳ',
            phaseEmoji: '',
            status: 'pregnancy_pending',
            isPeriodToday: false,
            isPmsToday: false,
            isOvulationToday: false,
            fertility: 'pregnancy_pending',
            fertilityLabel: 'Đang theo dõi thai kỳ',
            fertilityChancePercent: 0,
            title: 'Đã Ghi Nhận Que Thử HCG Dương Tính',
            advice: 'Bạn đã ghi nhận que thử thai HCG Dương tính. Hãy đặt lịch khám sản phụ khoa để siêu âm xác nhận vị trí túi thai và bổ sung Axit Folic kịp thời nhé.',
            adviceForSelf: 'Bạn đã ghi nhận que thử thai HCG Dương tính. Lịch nhắc kỳ kinh đã tạm dừng — hãy nghỉ ngơi nhẹ nhàng, bổ sung Axit Folic và đặt lịch khám sản phụ khoa nhé.',
            adviceForPartner: 'Cùng người thương giữ tâm lý thật bình an, chăm sóc bữa ăn giấc ngủ và chuẩn bị lịch khám sản phụ khoa nhé.',
        };
    } else if (!hormonalContraception && latestLHWithin48h) {
        fusedStatus.phase = 'ovulation';
        fusedStatus.phaseName = 'Cửa Sổ Rụng Trứng (Que LH Xác Nhận)';
        fusedStatus.phaseEmoji = '';
        fusedStatus.fertility = 'peak';
        fusedStatus.fertilityLabel = 'ĐỈNH ĐIỂM (Que LH Dương Tính)';
        fusedStatus.fertilityChancePercent = 32;
        fusedStatus.isOvulationToday = true;
        ovulationConfirmedByBiomarker = true;
        biomarkerNote = `Que LH ngày ${latestLHWithin48h.log_date} đạt đỉnh — trứng thường rụng trong 24–36h tới và kỳ tiếp theo đã tự cập nhật theo ngày rụng trứng!`;
    } else if (!hormonalContraception && bbtShift.detected) {
        ovulationConfirmedByBiomarker = true;
        biomarkerNote = `Thân nhiệt BBT tăng đều sau ngày ${bbtShift.ovulationDate} xác nhận pha hoàng thể đã bắt đầu${statusData.isDynamicShifted ? ' (lịch kỳ tới đã được điều chỉnh chuẩn theo thực tế).' : '.'}`;
    } else if (!hormonalContraception && todayLog?.cervical_mucus === 'eggwhite') {
        fusedStatus.fertility = 'peak';
        fusedStatus.fertilityLabel = 'ĐỈNH ĐIỂM (Dịch nhầy lòng trắng)';
        fusedStatus.fertilityChancePercent = 30;
        biomarkerNote = 'Dịch cổ tử cung dạng lòng trắng trứng cho thấy Estrogen đang đạt đỉnh — khả năng thụ thai ở mức cao!';
    }

    // 3. Delayed Period & Pregnancy Risk Alert (uses full activeCycleLogs, suppressed when HCG+ or EC taken within 72h!)
    let pregnancyRiskAlert = null;
    const hcgLateThreshold = Math.max(3, Math.ceil(cycleStats.stdDev || 0) + 2);
    if (!pregnancyPending && statusData.status === 'late' && statusData.daysLate >= hcgLateThreshold) {
        const hadUnprotectedInCycle = activeCycleLogs.some(
            l => l.intimacy === 'unprotected' && !hasEcWithinWindow(l.log_date)
        );
        if (hadUnprotectedInCycle) {
            pregnancyRiskAlert = {
                active: true,
                daysLate: statusData.daysLate,
                level: 'attention',
                title: 'Gợi ý thử que HCG kiểm tra',
                message: `Kỳ kinh đang trễ ${statusData.daysLate} ngày (vượt biên độ dao động thường lệ) và chu kỳ vừa qua có ghi nhận sinh hoạt không bảo vệ. Bạn nên thử que HCG bằng nước tiểu đầu tiên buổi sáng để an tâm nhất nhé.`,
            };
        }
    }

    const symptomPatterns = forCron
        ? []
        : computeSymptomPatterns(
            recent90Logs,
            cycleStats.cycles,
            effectiveCycleLength,
            effectiveDuration,
            lutealInfo.length,
            hormonalContraception
        );
    const clinicalAlerts = forCron ? [] : buildClinicalAlerts(recent90Logs, fusedStatus, lastPeriodYmd, todayYmd);
    const intimacyAnalytics = forCron
        ? null
        : computeIntimacyAnalytics(
            recent90Logs,
            lastPeriodYmd,
            fusedStatus.fertileWindowStart ?? 0,
            fusedStatus.fertileWindowEnd ?? 0
        );
    const bbtSeries = forCron ? [] : buildBbtSeries(recent90Logs, lastPeriodYmd);
    const cycleComparison = forCron
        ? []
        : buildCycleComparison(
            cycleStats.cycles,
            recentLogsAll,
            effectiveCycleLength,
            effectiveDuration,
            hormonalContraception,
            lutealInfo.length
        );
    const predictionMeta = pregnancyPending
        ? {
            windowStart: null,
            windowEnd: null,
            windowRadiusDays: 0,
            stdDev: Number((cycleStats.stdDev || 0).toFixed(2)),
            confidenceScore: 0,
            confidenceLabel: 'Đang theo dõi thai kỳ',
            personalLutealLength: lutealInfo.length,
            lutealSource: lutealInfo.source,
            isIrregular: Boolean(row?.is_irregular),
            hormonalContraception,
            reasons: ['Đã ghi nhận que thử HCG Dương tính — hệ thống tạm dừng dự báo kỳ kinh mới cho tới khi bạn cập nhật lại.'],
        }
        : buildPredictionMeta({
            predictLengths: cycleStats.predictLengths || [],
            stdDev: cycleStats.stdDev || 0,
            effectiveCycleLength: fusedStatus.cycleLength,
            lutealInfo,
            nextPeriodDate: fusedStatus.nextPeriodDate,
            ovulationDate: fusedStatus.ovulationDate,
            ovulationConfirmedByBiomarker,
            isDynamicShifted: fusedStatus.isDynamicShifted,
            biomarkerNote,
            unreliableSingleDayCount: cycleStats.unreliableSingleDayCount || 0,
            isIrregular: Boolean(row?.is_irregular),
            hormonalContraception,
        });
    const dayTimeline = forCron
        ? []
        : buildDayTimeline({
            todayYmd,
            lastPeriodYmd,
            effectiveCycleLength: fusedStatus.cycleLength,
            effectiveDuration,
            avgPeriodDuration: cycleStats.avgPeriodDuration || row.period_duration || 5,
            ovulationDay: fusedStatus.ovulationDay,
            fertileWindowStart: fusedStatus.fertileWindowStart,
            fertileWindowEnd: fusedStatus.fertileWindowEnd,
            predictionMeta,
            statusData: fusedStatus,
            cycles: cycleStats.cycles,
            logs: recentLogsAll,
            hormonalContraception,
            pregnancyPending,
        });
    const partnerCareForecast = (forCron || pregnancyPending)
        ? null
        : buildPartnerCareForecast({
            statusData: fusedStatus,
            symptomPatterns,
            shareLevel,
        });
    const shareIntimacyWithPartner = shareLevel === 'detailed' && Boolean(row?.share_intimacy_with_partner);

    const rawPayload = {
        ...fusedStatus,
        asOfDate: todayYmd,
        settingsCycleLength: row.cycle_length || 28,
        settingsPeriodDuration: row.period_duration || 5,
        isIrregular: Boolean(row?.is_irregular),
        hormonalContraception,
        pregnancyPending,
        lateSnoozeUntil: row?.late_snooze_until || null,
        lastPromptDismissedDate: row?.last_prompt_dismissed_date || null,
        advice: isCurrentUserFemale === true
            ? (fusedStatus.adviceForSelf || fusedStatus.advice)
            : (fusedStatus.adviceForPartner || fusedStatus.advice),
        cycleStats,
        predictionMeta,
        dayTimeline,
        pendingFlowConfirmations,
        partnerCareForecast,
        activeSos: careLoop.activeSos,
        latestCareEvent: careLoop.latestCareEvent,
        careTimeline: careLoop.careTimeline,
        emergencyAlert,
        emergencyPillNotice,
        pregnancyRiskAlert,
        clinicalAlerts,
        intimacyAnalytics,
        bbtSeries,
        cycleComparison,
        bbtShiftDetected: bbtShift.detected,
        biomarkerNote,
        ovulationConfirmedByBiomarker,
        symptomPatterns,
        notes: row.notes || '',
        femaleUserId,
        isCurrentUserFemale,
        shareLevel,
        shareIntimacyWithPartner,
        hiddenForRoom,
        trackingGoal,
        tzOffsetMinutes,
        reminders,
        localRemindersValidUntil: row.local_reminders_valid_until || null,
        partnerLocalRemindersValidUntil: row.partner_local_reminders_valid_until || null,
        updatedAt: row.updated_at,
    };

    return filterPeriodResponseForViewer(rawPayload, {
        isOwner: isCurrentUserFemale === true,
        shareLevel,
        hiddenForRoom,
    });
}

/**
 * Emits a privacy-safe sync signal to the partner ONLY when shareLevel !== 'private'.
 * Never leaks raw bleeding dates, endDates, or flow intents over Socket.io.
 */
function emitPartnerPeriodSync(coupleRoomId, ownerUserId, ownerCtx = null) {
    try {
        if (ownerCtx && (ownerCtx.shareLevel === 'private' || ownerCtx.hiddenForRoom)) {
            return;
        }
        const io = getIO();
        if (io) {
            io.to(`room:${coupleRoomId}`).except(`user:${ownerUserId}`).emit('period:cycles_updated', {
                syncRequired: true,
            });
        }
    } catch (err) {
        logger.warn('[Period] Socket emit skipped:', err.message);
    }
}

/**
 * GET /api/couple/period
 */
async function getPeriodData(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        const currentUserId = req.dbUser?.id || req.user?.id;
        const hasHeaderTz = hasExplicitTzParam(req);
        const hasClock = hasExplicitClockParam(req);
        const { todayYmd, tzOffset: parsedTz } = resolveTodayYmd(req, 420);

        if (hasHeaderTz) {
            pool.query(
                `UPDATE couple_period_settings SET tz_offset_minutes = $2 WHERE couple_room_id = $1 AND tz_offset_minutes IS DISTINCT FROM $2 AND female_user_id = $3`,
                [coupleRoomId, parsedTz, currentUserId]
            ).catch(() => {});
        }

        const snapshot = await buildPeriodSnapshot(
            pool,
            coupleRoomId,
            currentUserId,
            hasHeaderTz ? parsedTz : null,
            hasClock ? todayYmd : null
        );
        return res.json(snapshot);
    } catch (err) {
        logger.error('Error in getPeriodData:', err);
        return res.status(500).json({ error: 'Không lấy được thông tin chu kỳ' });
    }
}

/**
 * PUT /api/couple/period
 */
async function updatePeriodSettings(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);

        const {
            lastPeriodDate: rawLastPeriodDate,
            last_period_date,
            cycleLength: rawCycleLength,
            cycle_length,
            periodDuration: rawPeriodDuration,
            period_duration,
            notes,
            asFemale: rawAsFemale,
            as_female,
            shareLevel: rawShareLevel,
            share_level,
            hiddenForRoom: rawHiddenForRoom,
            hidden_for_room,
            trackingGoal: rawTrackingGoal,
            tracking_goal,
            shareIntimacyWithPartner: rawShareIntimacy,
            share_intimacy_with_partner,
            lutealLengthOverride: rawLutealOverride,
            luteal_length_override,
            isIrregular: rawIsIrregular,
            is_irregular,
            hormonalContraception: rawHormonalContraception,
            hormonal_contraception,
            prefillDurationDays: rawPrefillDuration,
            prefill_duration_days,
        } = req.body || {};

        const lastPeriodDate = rawLastPeriodDate ?? last_period_date;
        const hasIncomingDate = lastPeriodDate !== undefined && lastPeriodDate !== null && String(lastPeriodDate).trim() !== '';
        const parsedStartYmd = hasIncomingDate ? normalizeYMD(lastPeriodDate) : null;
        if (hasIncomingDate && !parsedStartYmd) {
            return res.status(400).json({ error: 'Ngày bắt đầu chu kỳ không hợp lệ' });
        }

        const cycleLength = rawCycleLength ?? cycle_length;
        const periodDuration = rawPeriodDuration ?? period_duration;
        const hasCycleLen = cycleLength !== undefined && cycleLength !== null;
        const hasPeriodDur = periodDuration !== undefined && periodDuration !== null;

        const asFemale = rawAsFemale ?? as_female;
        const shareLevel = ['gentle', 'detailed', 'private'].includes(rawShareLevel ?? share_level)
            ? (rawShareLevel ?? share_level)
            : null;
        const rawShareIntimacyVal = rawShareIntimacy ?? share_intimacy_with_partner;
        const shareIntimacyParam = typeof rawShareIntimacyVal === 'boolean' ? rawShareIntimacyVal : null;
        const hiddenForRoom = (rawHiddenForRoom ?? hidden_for_room);
        const trackingGoalRaw = rawTrackingGoal ?? tracking_goal;
        let trackingGoal = ['health', 'avoid_pregnancy', 'conceive'].includes(trackingGoalRaw)
            ? trackingGoalRaw
            : null;
        const rawLuteal = rawLutealOverride ?? luteal_length_override;
        const hasLutealField = rawLuteal !== undefined;
        const lutealOverrideVal = (rawLuteal === null || rawLuteal === '')
            ? null
            : clampInt(rawLuteal, PERIOD_THRESHOLDS.LUTEAL_MIN, PERIOD_THRESHOLDS.LUTEAL_MAX, 14);

        const rawIrregVal = rawIsIrregular ?? is_irregular;
        const hasIrregularField = typeof rawIrregVal === 'boolean';
        const isIrregularParam = hasIrregularField ? rawIrregVal : null;
        const rawHormonalVal = rawHormonalContraception ?? hormonal_contraception;
        const hormonalContraceptionParam = typeof rawHormonalVal === 'boolean' ? rawHormonalVal : null;
        if (hormonalContraceptionParam === true && trackingGoal === 'conceive') {
            trackingGoal = 'health';
        }
        const prefillDurationDays = (rawPrefillDuration ?? prefill_duration_days) === true;
        const explicitTz = hasExplicitTzParam(req);

        const txResult = await withPeriodTx(pool, coupleRoomId, async (client) => {
            const currentSetting = await client.query(
                `SELECT female_user_id, last_period_date::text as last_period_date, cycle_length, period_duration, tz_offset_minutes
                 FROM couple_period_settings WHERE couple_room_id = $1`,
                [coupleRoomId]
            );
            const existingSettings = currentSetting.rows[0] || null;
            let assignedFemaleId = existingSettings?.female_user_id;
            if (!assignedFemaleId) {
                const userRes = await client.query('SELECT gender FROM users WHERE id = $1', [userId]);
                if (userRes.rows[0]?.gender === 'female') {
                    assignedFemaleId = userId;
                } else if (userRes.rows[0]?.gender === 'male') {
                    return { errorStatus: 403, errorMsg: 'Chỉ bạn nữ mới có quyền cài đặt chu kỳ' };
                }
            } else if (assignedFemaleId !== userId) {
                return { errorStatus: 403, errorMsg: 'Chỉ bạn nữ mới có quyền cập nhật chu kỳ' };
            }

            if (!hasIncomingDate && !existingSettings?.last_period_date) {
                return { errorStatus: 400, errorMsg: 'Vui lòng chọn ngày bắt đầu chu kỳ đầu tiên' };
            }

            const savedTz = clampInt(existingSettings?.tz_offset_minutes, -720, 840, 420);
            const { todayYmd, tzOffset } = resolveTodayYmd(req, savedTz);
            if (parsedStartYmd && diffDaysYMD(todayYmd, parsedStartYmd) > 0) {
                return { errorStatus: 400, errorMsg: 'Ngày bắt đầu chu kỳ không thể ở tương lai' };
            }

            const cLen = hasCycleLen ? clampInt(cycleLength, 20, 45, 28) : (existingSettings?.cycle_length || 28);
            const pDur = hasPeriodDur ? clampInt(periodDuration, 2, 10, 5) : (existingSettings?.period_duration || 5);
            const targetFemaleId = (asFemale === true || asFemale === 'true') ? userId : (assignedFemaleId || userId);
            const effectiveStartYmd = parsedStartYmd || normalizeYMD(existingSettings?.last_period_date);
            const dateActuallyChanged = Boolean(
                parsedStartYmd && parsedStartYmd !== normalizeYMD(existingSettings?.last_period_date)
            );
            const tzToStore = explicitTz ? tzOffset : savedTz;

            await client.query(
                `INSERT INTO couple_period_settings (
                    couple_room_id, last_period_date, cycle_length, period_duration, notes,
                    female_user_id, share_level, hidden_for_room, tracking_goal, tz_offset_minutes,
                    share_intimacy_with_partner, luteal_length_override, is_irregular,
                    hormonal_contraception, updated_at
                 )
                 VALUES (
                    $1, $2, $3, $4, $5, $6, COALESCE($7, 'gentle'), COALESCE($8, FALSE), COALESCE($9, 'health'), $10,
                    CASE WHEN COALESCE($7, 'gentle') = 'detailed' THEN COALESCE($11, FALSE) ELSE FALSE END,
                    $12,
                    COALESCE($15, FALSE),
                    COALESCE($16, FALSE),
                    NOW()
                 )
                 ON CONFLICT (couple_room_id)
                 DO UPDATE SET
                    last_period_date = CASE WHEN $13 THEN EXCLUDED.last_period_date ELSE couple_period_settings.last_period_date END,
                    cycle_length = EXCLUDED.cycle_length,
                    period_duration = EXCLUDED.period_duration,
                    notes = COALESCE($5, couple_period_settings.notes),
                    female_user_id = COALESCE(couple_period_settings.female_user_id, EXCLUDED.female_user_id),
                    share_level = COALESCE($7, couple_period_settings.share_level),
                    hidden_for_room = COALESCE($8, couple_period_settings.hidden_for_room),
                    tracking_goal = CASE
                        WHEN COALESCE($16, couple_period_settings.hormonal_contraception) = TRUE
                             AND COALESCE($9, couple_period_settings.tracking_goal) = 'conceive'
                            THEN 'health'
                        ELSE COALESCE($9, couple_period_settings.tracking_goal)
                    END,
                    tz_offset_minutes = $10,
                    share_intimacy_with_partner = CASE
                        WHEN COALESCE($7, couple_period_settings.share_level) = 'detailed'
                            THEN COALESCE($11, couple_period_settings.share_intimacy_with_partner)
                        ELSE FALSE
                    END,
                    luteal_length_override = CASE WHEN $14 THEN $12 ELSE couple_period_settings.luteal_length_override END,
                    is_irregular = COALESCE($15, couple_period_settings.is_irregular),
                    hormonal_contraception = COALESCE($16, couple_period_settings.hormonal_contraception),
                    late_snooze_until = CASE WHEN $13 THEN NULL ELSE couple_period_settings.late_snooze_until END,
                    updated_at = NOW()`,
                [
                    coupleRoomId,
                    effectiveStartYmd,
                    cLen,
                    pDur,
                    notes !== undefined && notes !== null ? String(notes).slice(0, 1000) : null,
                    targetFemaleId,
                    shareLevel,
                    typeof hiddenForRoom === 'boolean' ? hiddenForRoom : (shareLevel === 'private' ? true : (shareLevel ? false : null)),
                    trackingGoal,
                    tzToStore,
                    shareIntimacyParam,
                    lutealOverrideVal,
                    dateActuallyChanged,
                    hasLutealField,
                    isIrregularParam,
                    hormonalContraceptionParam,
                ]
            );

            // ONLY touch cycle/flow rows when lastPeriodDate genuinely changed!
            if (dateActuallyChanged) {
                const latestCycleRes = await client.query(
                    `SELECT id, start_date::text as start_date
                     FROM couple_period_cycles
                     WHERE couple_room_id = $1
                     ORDER BY start_date DESC LIMIT 1`,
                    [coupleRoomId]
                );
                const prevStartYmd = latestCycleRes.rows[0]?.start_date || normalizeYMD(existingSettings?.last_period_date);

                if (prevStartYmd) {
                    const shiftDays = diffDaysYMD(prevStartYmd, parsedStartYmd);
                    // Amendment #4: Shifting lastPeriodDate LATER by 1..10 days -> clear orphaned flow logs
                    // in [prevStartYmd, parsedStartYmd - 1] (preserving symptoms/moods!) so no 1-day phantom cycle spawns.
                    if (shiftDays >= 1 && shiftDays <= 10) {
                        await client.query(
                            `UPDATE couple_period_daily_logs
                             SET flow_level = 0, flow_intent = NULL, updated_at = NOW()
                             WHERE couple_room_id = $1
                               AND log_date >= $2::date
                               AND log_date < $3::date
                               AND flow_level > 0`,
                            [coupleRoomId, prevStartYmd, parsedStartYmd]
                        );
                    }
                    // Shifting EARLIER by 1..14 days -> clear 'new_cycle' intent on prevStartYmd so it merges cleanly instead of reverting!
                    if (shiftDays >= -14 && shiftDays <= -1) {
                        await client.query(
                            `UPDATE couple_period_daily_logs
                             SET flow_intent = NULL, updated_at = NOW()
                             WHERE couple_room_id = $1
                               AND log_date = $2::date
                               AND flow_intent = 'new_cycle'`,
                            [coupleRoomId, prevStartYmd]
                        );
                    }
                    // Also remove auto-backed log from previous start if shifted nearby (<= 14d)
                    if (Math.abs(shiftDays) <= 14) {
                        await client.query(
                            `UPDATE couple_period_daily_logs
                             SET flow_level = 0, flow_intent = NULL, updated_at = NOW()
                             WHERE couple_room_id = $1
                               AND log_date = $2::date
                               AND flow_source = 'auto'`,
                            [coupleRoomId, prevStartYmd]
                        );
                    }
                }

                // Back the new start date with an auto log row (never overwrite existing user flow_level!)
                await client.query(
                    `INSERT INTO couple_period_daily_logs (
                        couple_room_id, log_date, flow_level, flow_intent, flow_source, created_by, updated_at
                     )
                     VALUES ($1, $2, 2, 'new_cycle', 'auto', $3, NOW())
                     ON CONFLICT (couple_room_id, log_date)
                     DO UPDATE SET
                        flow_level = CASE
                            WHEN couple_period_daily_logs.flow_source = 'user' AND couple_period_daily_logs.flow_level > 0
                                THEN couple_period_daily_logs.flow_level
                            ELSE GREATEST(couple_period_daily_logs.flow_level, 2)
                        END,
                        flow_intent = 'new_cycle',
                        flow_source = CASE
                            WHEN couple_period_daily_logs.flow_level > 0 THEN couple_period_daily_logs.flow_source
                            ELSE 'auto'
                        END,
                        updated_at = NOW()`,
                    [coupleRoomId, parsedStartYmd, userId]
                );

                // Amendment #2: Optional prefill of consecutive bleeding days [start+1 .. min(start+dur-1, today)]
                // Strictly preserves any existing user-entered flow_level > 0 rows!
                if (prefillDurationDays && pDur >= 2) {
                    const maxFill = addDaysYMD(parsedStartYmd, pDur - 1);
                    const fillEnd = maxFill <= todayYmd ? maxFill : todayYmd;
                    const fillSpan = diffDaysYMD(parsedStartYmd, fillEnd);
                    for (let offset = 1; offset <= fillSpan; offset++) {
                        const d = addDaysYMD(parsedStartYmd, offset);
                        await client.query(
                            `INSERT INTO couple_period_daily_logs (
                                couple_room_id, log_date, flow_level, flow_intent, flow_source, created_by, updated_at
                             )
                             VALUES ($1, $2, 2, NULL, 'auto', $3, NOW())
                             ON CONFLICT (couple_room_id, log_date)
                             DO UPDATE SET
                                flow_level = CASE
                                    WHEN couple_period_daily_logs.flow_source = 'user' AND couple_period_daily_logs.flow_level > 0
                                        THEN couple_period_daily_logs.flow_level
                                    ELSE 2
                                END,
                                flow_source = CASE
                                    WHEN couple_period_daily_logs.flow_source = 'user' AND couple_period_daily_logs.flow_level > 0
                                        THEN 'user'
                                    ELSE 'auto'
                                END,
                                updated_at = NOW()`,
                            [coupleRoomId, d, userId]
                        );
                    }
                }

                await rebuildCyclesFromLogs(client, coupleRoomId, userId, todayYmd);
            }
            return { ok: true, todayYmd, tzToStore };
        });

        if (txResult?.errorStatus) {
            return res.status(txResult.errorStatus).json({ error: txResult.errorMsg });
        }

        const ownerPayload = await buildPeriodSnapshot(
            pool,
            coupleRoomId,
            userId,
            txResult.tzToStore,
            hasExplicitClockParam(req) ? txResult.todayYmd : null
        );

        try {
            const io = getIO();
            if (io) {
                io.to(`user:${userId}`).emit('period:updated', ownerPayload);
                io.to(`room:${coupleRoomId}`).except(`user:${userId}`).emit('period:updated', {
                    syncRequired: true,
                    updatedBy: userId,
                });
            }
        } catch (wsErr) {
            logger.warn('Socket broadcast failed for period:updated:', wsErr);
        }

        return res.json(ownerPayload);
    } catch (err) {
        logger.error('Error in updatePeriodSettings:', err);
        return res.status(500).json({ error: 'Không lưu được cài đặt chu kỳ' });
    }
}

/**
 * PUT /api/couple/period/reminders
 * Save customizable period & pill reminder preferences (female owner only).
 */
async function updatePeriodReminders(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if (!ownerCtx.isOwner) {
            return res.status(403).json({ error: 'Chỉ bạn nữ mới có quyền cài đặt nhắc nhở chu kỳ' });
        }

        const body = req.body || {};
        const enabled = body.enabled !== false;
        const daysBefore = clampInt(body.daysBefore ?? body.days_before, 1, 5, 2);
        const ovulation = body.ovulation !== false;
        const late = body.late !== false;
        const partnerBefore = body.partnerBefore ?? body.partner_before;
        const hour = clampInt(body.hour ?? body.reminderHour, 7, 22, 9);
        const pillEnabled = Boolean(body.pillEnabled ?? body.pill_enabled);
        const rawPillTime = String(body.pillTime ?? body.pill_time ?? '21:00').trim();
        const pillTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(rawPillTime) ? rawPillTime : '21:00';
        const rawDiscreet = body.discreetMode ?? body.discreet_mode ?? body.discreetNotifications ?? body.discreet_notifications;
        const discreetParam = typeof rawDiscreet === 'boolean' ? rawDiscreet : null;
        const tzOffset = hasExplicitTzParam(req)
            ? parseTzOffsetMinutes(req, ownerCtx.tzOffsetMinutes)
            : ownerCtx.tzOffsetMinutes;

        await pool.query(
            `INSERT INTO couple_period_settings (
                couple_room_id, female_user_id, tz_offset_minutes,
                reminder_enabled, reminder_days_before, reminder_ovulation,
                reminder_late, reminder_partner_before, reminder_hour,
                pill_reminder_enabled, pill_reminder_time, discreet_notifications, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, COALESCE($12, FALSE), NOW())
             ON CONFLICT (couple_room_id)
             DO UPDATE SET
                tz_offset_minutes = $3,
                reminder_enabled = $4,
                reminder_days_before = $5,
                reminder_ovulation = $6,
                reminder_late = $7,
                reminder_partner_before = $8,
                reminder_hour = $9,
                pill_reminder_enabled = $10,
                pill_reminder_time = $11,
                discreet_notifications = COALESCE($12, couple_period_settings.discreet_notifications),
                updated_at = NOW()`,
            [
                coupleRoomId,
                ownerCtx.femaleUserId || userId,
                tzOffset,
                enabled,
                daysBefore,
                ovulation,
                late,
                partnerBefore === false ? false : true,
                hour,
                pillEnabled,
                pillTime,
                discreetParam,
            ]
        );

        const snapshot = await buildPeriodSnapshot(pool, coupleRoomId, userId, hasExplicitTzParam(req) ? tzOffset : null);

        try {
            const io = getIO();
            if (io) {
                io.to(`room:${coupleRoomId}`).except(`user:${userId}`).emit('period:updated', {
                    syncRequired: true,
                });
            }
        } catch (err) {
            logger.warn('[Period] Socket emit skipped:', err.message);
        }

        return res.json({
            success: true,
            reminders: snapshot.reminders,
            period: snapshot,
        });
    } catch (err) {
        logger.error('Error in updatePeriodReminders:', err);
        return res.status(500).json({ error: 'Không lưu được cài đặt nhắc nhở' });
    }
}

/**
 * PUT /api/couple/period/partner-prefs
 * Lets partner configure discreet lock-screen care reminders independently.
 */
async function updatePartnerPreferences(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if ((ownerCtx.femaleUserId && ownerCtx.isOwner) || (!ownerCtx.femaleUserId && ownerCtx.userGender === 'female')) {
            return res.status(403).json({ error: 'Tùy chọn này dành cho người đồng hành chăm sóc' });
        }
        const raw =
            req.body?.partnerDiscreetMode ??
            req.body?.partner_discreet_mode ??
            req.body?.partnerDiscreetNotifications ??
            req.body?.partner_discreet_notifications ??
            false;
        const partnerDiscreetMode = Boolean(raw);

        await pool.query(
            `INSERT INTO couple_period_settings (
                couple_room_id, partner_discreet_notifications, updated_at
             )
             VALUES ($1, $2, NOW())
             ON CONFLICT (couple_room_id)
             DO UPDATE SET
                partner_discreet_notifications = $2,
                updated_at = NOW()`,
            [coupleRoomId, partnerDiscreetMode]
        );

        const tzOffset = hasExplicitTzParam(req)
            ? parseTzOffsetMinutes(req, ownerCtx.tzOffsetMinutes)
            : null;
        const snapshot = await buildPeriodSnapshot(pool, coupleRoomId, userId, tzOffset);
        return res.json({
            success: true,
            partnerDiscreetMode,
            period: snapshot,
        });
    } catch (err) {
        logger.error('Error in updatePartnerPreferences:', err);
        return res.status(500).json({ error: 'Không lưu được tùy chọn nhắc chăm sóc' });
    }
}

/**
 * PUT /api/couple/period/reminders/ack
 * Records the furthest offline local notification timestamp scheduled on female OR partner device.
 * Cron server ONLY sends fallback push when validUntil IS NULL or NOW() > validUntil.
 */
async function ackLocalReminders(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);

        const rawValidUntil = req.body?.validUntil ?? req.body?.valid_until ?? null;
        let validUntilIso = null;
        if (rawValidUntil) {
            const parsed = new Date(rawValidUntil);
            if (Number.isNaN(parsed.getTime())) {
                return res.status(400).json({ error: 'Mốc validUntil không hợp lệ' });
            }
            validUntilIso = parsed.toISOString();
        }

        if (ownerCtx.isOwner) {
            await pool.query(
                `INSERT INTO couple_period_settings (
                    couple_room_id, female_user_id, local_reminders_valid_until, updated_at
                 )
                 VALUES ($1, $2, $3::timestamptz, NOW())
                 ON CONFLICT (couple_room_id)
                 DO UPDATE SET
                    local_reminders_valid_until = $3::timestamptz,
                    updated_at = NOW()`,
                [coupleRoomId, ownerCtx.femaleUserId || userId, validUntilIso]
            );
            return res.json({ success: true, role: 'female', validUntil: validUntilIso });
        }

        await pool.query(
            `INSERT INTO couple_period_settings (
                couple_room_id, partner_local_reminders_valid_until, updated_at
             )
             VALUES ($1, $2::timestamptz, NOW())
             ON CONFLICT (couple_room_id)
             DO UPDATE SET
                partner_local_reminders_valid_until = $2::timestamptz,
                updated_at = NOW()`,
            [coupleRoomId, validUntilIso]
        );
        return res.json({ success: true, role: 'partner', validUntil: validUntilIso });
    } catch (err) {
        logger.error('Error in ackLocalReminders:', err);
        return res.status(500).json({ error: 'Không cập nhật được trạng thái lịch nhắc' });
    }
}

/**
 * POST /api/couple/period/snooze-late
 * Lets the female owner defer late-period alerts by 2, 3, or 5 days or dismiss today's proactive card.
 */
async function snoozeLatePeriod(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if (!ownerCtx.isOwner) {
            return res.status(403).json({ error: 'Chỉ bạn nữ mới có quyền hoãn nhắc kỳ kinh' });
        }

        const { todayYmd, tzOffset } = resolveTodayYmd(req, 420);
        const dismissPrompt = req.body?.dismissPrompt === true || req.body?.dismiss_prompt === true;

        if (dismissPrompt) {
            await pool.query(
                `UPDATE couple_period_settings
                 SET last_prompt_dismissed_date = $2::date, updated_at = NOW()
                 WHERE couple_room_id = $1`,
                [coupleRoomId, todayYmd]
            );
        } else {
            const allowedDays = [2, 3, 5];
            const rawDays = parseInt(req.body?.days, 10);
            const days = allowedDays.includes(rawDays) ? rawDays : 2;
            const snoozeUntil = addDaysYMD(todayYmd, days);
            await pool.query(
                `UPDATE couple_period_settings
                 SET late_snooze_until = $2::date,
                     last_prompt_dismissed_date = $3::date,
                     updated_at = NOW()
                 WHERE couple_room_id = $1`,
                [coupleRoomId, snoozeUntil, todayYmd]
            );
        }

        const snapshot = await buildPeriodSnapshot(pool, coupleRoomId, userId, tzOffset, todayYmd);
        return res.json({ success: true, period: snapshot });
    } catch (err) {
        logger.error('Error in snoozeLatePeriod:', err);
        return res.status(500).json({ error: 'Không thể cập nhật trạng thái chờ kỳ' });
    }
}

/**
 * POST /api/couple/period/sos
 */
async function sendPeriodSOS(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const senderId = req.dbUser?.id || req.user?.id;

        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, senderId);
        if ((ownerCtx.femaleUserId && !ownerCtx.isOwner) || (!ownerCtx.femaleUserId && ownerCtx.userGender === 'male')) {
            return res.status(403).json({ error: 'Chỉ chủ chu kỳ mới có thể gửi tín hiệu SOS chăm sóc' });
        }
        const { note = 'Mình đang hơi mệt và đau bụng, cần được ôm vỗ về một chút...', symptom = 'cramps' } = req.body || {};
        const cleanNote = String(note).trim().slice(0, 400) || 'Mình đang hơi mệt và cần được dỗ dành một chút...';
        const cleanSymptom = String(symptom).trim().slice(0, 60) || 'cramps';

        const [partnerRes, senderRes, settingsRes] = await Promise.all([
            pool.query(
                `SELECT u.id, u.display_name, u.fcm_token
                 FROM users u
                 JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                 WHERE cr.id = $1 AND u.id != $2`,
                [coupleRoomId, senderId]
            ),
            pool.query(`SELECT display_name FROM users WHERE id = $1`, [senderId]),
            pool.query(
                `SELECT partner_discreet_notifications FROM couple_period_settings WHERE couple_room_id = $1`,
                [coupleRoomId]
            ),
        ]);

        const partner = partnerRes.rows[0];
        const senderName = senderRes.rows[0]?.display_name || 'Người thương';
        const partnerDiscreet = Boolean(settingsRes.rows[0]?.partner_discreet_notifications);

        let insertedId = null;
        let createdIso = new Date().toISOString();
        try {
            const insertRes = await pool.query(
                `INSERT INTO couple_period_care_events (
                    couple_room_id, sender_user_id, event_type, symptom, message
                 )
                 VALUES ($1, $2, 'sos', $3, $4)
                 RETURNING id, created_at`,
                [coupleRoomId, senderId, cleanSymptom, cleanNote]
            );
            insertedId = insertRes.rows[0]?.id ? String(insertRes.rows[0].id) : null;
            if (insertRes.rows[0]?.created_at) {
                createdIso = new Date(insertRes.rows[0].created_at).toISOString();
            }
        } catch (dbErr) {
            logger.warn('Persist period SOS failed (continuing realtime):', dbErr.message);
        }

        const sosPayload = {
            id: insertedId,
            eventType: 'sos',
            senderId,
            senderName,
            symptom: cleanSymptom,
            note: cleanNote,
            message: cleanNote,
            sentAt: createdIso,
            createdAt: createdIso,
        };

        try {
            const io = getIO();
            if (io) {
                io.to(`room:${coupleRoomId}`).except(`user:${senderId}`).emit('period:sos', sosPayload);
            }
        } catch (wsErr) {
            logger.warn('Socket emit failed for period:sos:', wsErr);
        }

        if (partner && partner.fcm_token && !isUserOnline(partner.id)) {
            try {
                await sendPushNotification({
                    token: partner.fcm_token,
                    title: partnerDiscreet
                        ? 'LOVE+ · Lời nhắn nhẹ nhàng'
                        : `${senderName} cần bạn dỗ dành nè!`,
                    body: partnerDiscreet
                        ? 'Người thương vừa gửi một tín hiệu nhỏ, mở LOVE+ để xem nhé'
                        : cleanNote,
                    data: {
                        type: 'PERIOD_SOS',
                        sosId: insertedId || '',
                        symptom: cleanSymptom,
                        senderName: String(senderName),
                    },
                });
            } catch (fcmErr) {
                logger.warn('FCM send failed for period SOS:', fcmErr);
            }
        }

        return res.json({
            success: true,
            message: 'Đã gửi tín hiệu tới người ấy',
            sos: sosPayload,
        });
    } catch (err) {
        logger.error('Error in sendPeriodSOS:', err);
        return res.status(500).json({ error: 'Không gửi được tín hiệu SOS' });
    }
}

/**
 * POST /api/couple/period/sos/:id/ack
 * Marks an active SOS signal as acknowledged/seen by the partner.
 */
async function ackPeriodSOS(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        const sosId = String(req.params?.id || '').trim();
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }
        if (!UUID_RE.test(sosId)) {
            return res.status(400).json({ error: 'Mã tín hiệu SOS không hợp lệ' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if ((ownerCtx.femaleUserId && ownerCtx.isOwner) || (!ownerCtx.femaleUserId && ownerCtx.userGender === 'female')) {
            return res.status(403).json({ error: 'Chỉ người đồng hành mới xác nhận tín hiệu SOS' });
        }
        const ackRes = await pool.query(
            `UPDATE couple_period_care_events
             SET acknowledged_at = COALESCE(acknowledged_at, NOW())
             WHERE id = $1 AND couple_room_id = $2 AND event_type = 'sos'
             RETURNING id`,
            [sosId, coupleRoomId]
        );
        if ((ackRes.rowCount ?? ackRes.rows?.length ?? 0) === 0) {
            return res.status(404).json({ error: 'Không tìm thấy tín hiệu SOS thuộc phòng đôi của bạn' });
        }

        try {
            const io = getIO();
            if (io) {
                io.to(`room:${coupleRoomId}`).emit('period:sos_acked', {
                    sosId,
                    acknowledgedBy: userId,
                });
            }
        } catch (wsErr) {
            logger.warn('Socket emit failed for period:sos_acked:', wsErr);
        }

        return res.json({ success: true, sosId });
    } catch (err) {
        logger.error('Error in ackPeriodSOS:', err);
        return res.status(500).json({ error: 'Không thể cập nhật trạng thái tín hiệu' });
    }
}

/**
 * POST /api/couple/period/care
 */
async function sendPeriodCare(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const senderId = req.dbUser?.id || req.user?.id;

        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, senderId);
        if ((ownerCtx.femaleUserId && ownerCtx.isOwner) || (!ownerCtx.femaleUserId && ownerCtx.userGender === 'female')) {
            return res.status(403).json({ error: 'Tín hiệu chăm sóc này dành cho người đồng hành gửi tới bạn nữ' });
        }
        const {
            message = 'Đang chuẩn bị trà gừng ấm và qua ôm bạn thật chặt đây',
            actionType = 'care',
            emoji = '🧋',
            replyToSosId = null,
            reply_to_sos_id = null,
        } = req.body || {};

        const cleanMsg = String(message).trim().slice(0, 300) || 'Đang quan tâm và chăm sóc bạn đây';
        const cleanEmoji = String(emoji).trim().slice(0, 12) || '💕';
        const cleanActionType = String(actionType).trim().slice(0, 32) || 'care';
        const rawSosId = String(replyToSosId ?? reply_to_sos_id ?? '').trim();
        let validSosId = null;
        if (rawSosId.length > 0) {
            if (!UUID_RE.test(rawSosId)) {
                return res.status(400).json({ error: 'Mã tín hiệu phản hồi không hợp lệ' });
            }
            const sosCheck = await pool.query(
                `SELECT id, couple_room_id, event_type FROM couple_period_care_events WHERE id = $1`,
                [rawSosId]
            );
            const targetRow = sosCheck.rows[0];
            if (!targetRow || String(targetRow.couple_room_id) !== String(coupleRoomId) || targetRow.event_type !== 'sos') {
                return res.status(404).json({ error: 'Không tìm thấy tín hiệu SOS thuộc phòng đôi của bạn' });
            }
            validSosId = rawSosId;
        }

        const [partnerRes, senderRes, settingsRes] = await Promise.all([
            pool.query(
                `SELECT u.id, u.display_name, u.fcm_token
                 FROM users u
                 JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                 WHERE cr.id = $1 AND u.id != $2`,
                [coupleRoomId, senderId]
            ),
            pool.query(`SELECT display_name FROM users WHERE id = $1`, [senderId]),
            pool.query(
                `SELECT discreet_notifications FROM couple_period_settings WHERE couple_room_id = $1`,
                [coupleRoomId]
            ),
        ]);
        const partner = partnerRes.rows[0];
        const senderName = senderRes.rows[0]?.display_name || 'Người thương';
        const femaleDiscreet = Boolean(settingsRes.rows[0]?.discreet_notifications);

        let insertedId = null;
        let createdIso = new Date().toISOString();
        try {
            const insertRes = await pool.query(
                `INSERT INTO couple_period_care_events (
                    couple_room_id, sender_user_id, event_type, action_type, message, parent_event_id
                 )
                 VALUES ($1, $2, 'care', $3, $4, $5)
                 RETURNING id, created_at`,
                [coupleRoomId, senderId, cleanActionType, cleanMsg, validSosId]
            );
            insertedId = insertRes.rows[0]?.id ? String(insertRes.rows[0].id) : null;
            if (insertRes.rows[0]?.created_at) {
                createdIso = new Date(insertRes.rows[0].created_at).toISOString();
            }

            // Sending a care response resolves any pending SOS up to this care event's timestamp for this room.
            if (validSosId) {
                await pool.query(
                    `UPDATE couple_period_care_events
                     SET acknowledged_at = COALESCE(acknowledged_at, NOW())
                     WHERE couple_room_id = $1 AND event_type = 'sos'
                       AND (id = $2 OR (acknowledged_at IS NULL AND created_at >= NOW() - INTERVAL '24 hours' AND created_at <= $3::timestamptz))`,
                    [coupleRoomId, validSosId, createdIso]
                );
            } else {
                await pool.query(
                    `UPDATE couple_period_care_events
                     SET acknowledged_at = COALESCE(acknowledged_at, NOW())
                     WHERE couple_room_id = $1 AND event_type = 'sos'
                       AND acknowledged_at IS NULL AND created_at >= NOW() - INTERVAL '24 hours' AND created_at <= $2::timestamptz`,
                    [coupleRoomId, createdIso]
                );
            }
        } catch (dbErr) {
            logger.warn('Persist period care failed (continuing realtime):', dbErr.message);
        }

        const carePayload = {
            id: insertedId,
            eventType: 'care',
            senderId,
            senderName,
            actionType: cleanActionType,
            emoji: cleanEmoji,
            message: cleanMsg,
            parentEventId: validSosId,
            thankedByGirl: false,
            thankedAt: null,
            sentAt: createdIso,
            createdAt: createdIso,
        };

        try {
            const io = getIO();
            if (io) {
                io.to(`room:${coupleRoomId}`).emit('period:care', carePayload);
            }
        } catch (wsErr) {
            logger.warn('Socket emit failed for period:care:', wsErr);
        }

        // Only send FCM push when partner is offline so online devices don't get double notification
        let pushSent = false;
        if (partner && partner.fcm_token && !isUserOnline(partner.id)) {
            try {
                pushSent = await sendPushNotification({
                    token: partner.fcm_token,
                    title: femaleDiscreet
                        ? 'LOVE+ · Có lời nhắn dành cho bạn'
                        : `${senderName} gửi lời quan tâm tới bạn`,
                    body: femaleDiscreet
                        ? `${senderName} vừa gửi một lời nhắn ấm áp trên LOVE+`
                        : cleanMsg,
                    data: {
                        type: 'PERIOD_CARE',
                        careId: insertedId || '',
                        actionType: cleanActionType,
                        emoji: cleanEmoji,
                        senderName: String(senderName),
                    },
                });
            } catch (fcmErr) {
                logger.warn('FCM send failed for period care:', fcmErr);
            }
        }

        return res.json({
            success: true,
            pushSent,
            message: 'Đã gửi sự quan tâm tới người ấy',
            care: carePayload,
        });
    } catch (err) {
        logger.error('Error in sendPeriodCare:', err);
        return res.status(500).json({ error: 'Không gửi được lời quan tâm' });
    }
}

/**
 * POST /api/couple/period/care/thanks
 * Lets the cycle owner send a 1-tap heart/thanks back to close the daily care loop.
 */
async function sendPeriodCareThanks(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const senderId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, senderId);
        if ((ownerCtx.femaleUserId && !ownerCtx.isOwner) || (!ownerCtx.femaleUserId && ownerCtx.userGender === 'male')) {
            return res.status(403).json({ error: 'Chỉ chủ chu kỳ mới có thể thả tim cảm ơn lời chăm sóc' });
        }
        const rawCareId = String(req.body?.careEventId ?? req.body?.care_event_id ?? '').trim();
        let validCareId = null;
        if (rawCareId.length > 0) {
            if (!UUID_RE.test(rawCareId)) {
                return res.status(400).json({ error: 'Mã lời chăm sóc không hợp lệ' });
            }
            const careCheck = await pool.query(
                `SELECT id, couple_room_id, event_type FROM couple_period_care_events WHERE id = $1`,
                [rawCareId]
            );
            const targetRow = careCheck.rows[0];
            if (!targetRow || String(targetRow.couple_room_id) !== String(coupleRoomId) || targetRow.event_type !== 'care') {
                return res.status(404).json({ error: 'Không tìm thấy lời chăm sóc thuộc phòng đôi của bạn' });
            }
            validCareId = rawCareId;
        }
        const cleanMsg =
            String(req.body?.message ?? '').trim().slice(0, 200) ||
            'Cảm ơn người thương thật nhiều vì đã luôn quan tâm!';

        const [partnerRes, senderRes, settingsRes] = await Promise.all([
            pool.query(
                `SELECT u.id, u.display_name, u.fcm_token
                 FROM users u
                 JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                 WHERE cr.id = $1 AND u.id != $2`,
                [coupleRoomId, senderId]
            ),
            pool.query(`SELECT display_name FROM users WHERE id = $1`, [senderId]),
            pool.query(
                `SELECT partner_discreet_notifications FROM couple_period_settings WHERE couple_room_id = $1`,
                [coupleRoomId]
            ),
        ]);

        const partner = partnerRes.rows[0];
        const senderName = senderRes.rows[0]?.display_name || 'Người thương';
        const partnerDiscreet = Boolean(settingsRes.rows[0]?.partner_discreet_notifications);

        const insertRes = await pool.query(
            `INSERT INTO couple_period_care_events (
                couple_room_id, sender_user_id, event_type, action_type, message, parent_event_id
             )
             VALUES ($1, $2, 'thanks', 'thanks', $3, $4)
             RETURNING id, created_at`,
            [coupleRoomId, senderId, cleanMsg, validCareId]
        );
        const thanksId = insertRes.rows[0]?.id ? String(insertRes.rows[0].id) : null;
        const createdIso = insertRes.rows[0]?.created_at
            ? new Date(insertRes.rows[0].created_at).toISOString()
            : new Date().toISOString();

        const thanksPayload = {
            id: thanksId,
            eventType: 'thanks',
            senderId,
            senderName,
            parentEventId: validCareId,
            message: cleanMsg,
            createdAt: createdIso,
        };

        try {
            const io = getIO();
            if (io) {
                io.to(`room:${coupleRoomId}`).emit('period:care_thanks', thanksPayload);
            }
        } catch (wsErr) {
            logger.warn('Socket emit failed for period:care_thanks:', wsErr);
        }

        if (partner && partner.fcm_token && !isUserOnline(partner.id)) {
            await sendPushNotification({
                token: partner.fcm_token,
                title: partnerDiscreet ? 'LOVE+ · Phản hồi nhỏ' : `${senderName} đã thả tim cảm ơn bạn`,
                body: partnerDiscreet
                    ? 'Người thương vừa gửi một phản hồi ấm áp cho bạn'
                    : cleanMsg,
                data: {
                    type: 'PERIOD_CARE',
                    actionType: 'thanks',
                    senderName: String(senderName),
                },
            }).catch(() => {});
        }

        return res.json({ success: true, thanks: thanksPayload });
    } catch (err) {
        logger.error('Error in sendPeriodCareThanks:', err);
        return res.status(500).json({ error: 'Không gửi được lời cảm ơn' });
    }
}

/**
 * POST /api/couple/period/role
 * Prevent partner from silently overwriting an already configured cycle owner.
 */
async function setPeriodRole(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        const { role } = req.body || {};

        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }
        if (role !== 'female' && role !== 'male') {
            return res.status(400).json({ error: 'Vai trò không hợp lệ (chỉ chấp nhận female hoặc male)' });
        }

        await ensurePeriodTables(pool);

        const txOut = await withPeriodTx(pool, coupleRoomId, async (client) => {
            const [existingRes, hasDataRes] = await Promise.all([
                client.query(
                    `SELECT female_user_id, last_period_date::text as last_period_date
                     FROM couple_period_settings WHERE couple_room_id = $1`,
                    [coupleRoomId]
                ),
                client.query(
                    `SELECT
                        EXISTS (SELECT 1 FROM couple_period_daily_logs WHERE couple_room_id = $1) AS has_logs,
                        EXISTS (SELECT 1 FROM couple_period_cycles WHERE couple_room_id = $1) AS has_cycles`,
                    [coupleRoomId]
                ),
            ]);
            const existing = existingRes.rows[0];
            const hasRecords = Boolean(
                existing?.last_period_date ||
                hasDataRes.rows[0]?.has_logs ||
                hasDataRes.rows[0]?.has_cycles
            );

            // Strictly block partner takeover whenever female_user_id belongs to the other user (even if last_period_date is NULL!),
            // and block reassigning ownership once cycle/log records exist.
            if (existing?.female_user_id && existing.female_user_id !== userId) {
                return {
                    errorStatus: 403,
                    errorMsg: 'Chu kỳ của phòng đôi đã thuộc về người thương của bạn. Bạn không thể chiếm quyền chủ chu kỳ.',
                };
            }
            if (role === 'male' && existing?.female_user_id === userId && hasRecords) {
                return {
                    errorStatus: 403,
                    errorMsg: 'Phòng đôi đã có dữ liệu chu kỳ của bạn. Hãy dùng chế độ Xem thử giao diện người thương thay vì chuyển quyền.',
                };
            }

            let femaleUserId = null;
            if (role === 'female') {
                femaleUserId = userId;
            } else if (role === 'male') {
                const roomRes = await client.query(
                    `SELECT user_a_id, user_b_id FROM couple_rooms WHERE id = $1`,
                    [coupleRoomId]
                );
                if (roomRes.rows.length) {
                    const r = roomRes.rows[0];
                    femaleUserId = (r.user_a_id === userId) ? r.user_b_id : r.user_a_id;
                }
            }

            if (femaleUserId) {
                await client.query(
                    `INSERT INTO couple_period_settings (couple_room_id, female_user_id, updated_at)
                     VALUES ($1, $2, NOW())
                     ON CONFLICT (couple_room_id)
                     DO UPDATE SET female_user_id = $2, updated_at = NOW()`,
                    [coupleRoomId, femaleUserId]
                );
            }
            return { femaleUserId };
        });

        if (txOut?.errorStatus) {
            return res.status(txOut.errorStatus).json({ error: txOut.errorMsg });
        }

        const femaleUserId = txOut.femaleUserId;
        if (femaleUserId) {
            try {
                const io = getIO();
                if (io) {
                    io.to(`room:${coupleRoomId}`).emit('period:role_synced', { femaleUserId });
                }
            } catch (err) {
                logger.warn('[Period] Socket emit skipped:', err.message);
            }
        }

        return res.json({
            success: true,
            femaleUserId,
            isCurrentUserFemale: femaleUserId === userId,
        });
    } catch (err) {
        logger.error('Error in setPeriodRole:', err);
        return res.status(500).json({ error: 'Không lưu được vai trò' });
    }
}

/**
 * GET /api/couple/period/logs
 */
async function getDailyLogs(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const currentUserId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, currentUserId);
        if (!ownerCtx.isOwner && (ownerCtx.shareLevel === 'private' || ownerCtx.hiddenForRoom)) {
            return res.json({ success: true, hidden: true, logs: [] });
        }
        // In gentle share mode, never expose raw symptoms, moods, pain levels, or flow logs to partner.
        if (!ownerCtx.isOwner && ownerCtx.shareLevel === 'gentle') {
            return res.json({ success: true, logs: [] });
        }

        const { month, startDate, endDate } = req.query;
        const { todayYmd } = resolveTodayYmd(req, ownerCtx.tzOffsetMinutes);
        let query = `
            SELECT id, log_date::text as log_date, flow_level, flow_intent, flow_source,
                   pain_level, moods, symptoms,
                   cervical_mucus, temperature, lh_test, intimacy, contraceptive,
                   pain_meds, spotting, flow_color, intimacy_details, pill_status,
                   discharge_details, hcg_test, digestion, supplements, lifestyle,
                   notes, created_by, updated_at
            FROM couple_period_daily_logs
            WHERE couple_room_id = $1
        `;
        const params = [coupleRoomId];

        if (month !== undefined && month !== null && String(month).trim() !== '') {
            const mStr = String(month).trim();
            if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mStr)) {
                return res.status(400).json({ error: 'Tháng tra cứu không hợp lệ (định dạng YYYY-MM)' });
            }
            params.push(`${mStr}-01`);
            query += ` AND log_date >= $2 AND log_date < ($2::date + INTERVAL '1 month')`;
        } else if (startDate !== undefined || endDate !== undefined) {
            const cleanStart = normalizeYMD(startDate);
            const cleanEnd = normalizeYMD(endDate);
            if (!cleanStart || !cleanEnd) {
                return res.status(400).json({ error: 'Khoảng ngày tra cứu không hợp lệ' });
            }
            params.push(cleanStart, cleanEnd);
            query += ` AND log_date >= $2 AND log_date <= $3`;
        } else {
            params.push(todayYmd);
            query += ` AND log_date >= ($2::date - INTERVAL '120 days') AND log_date <= ($2::date + INTERVAL '45 days')`;
        }

        query += ` ORDER BY log_date ASC`;

        const result = await pool.query(query, params);
        const normalizedLogs = result.rows.map((r) => {
            const parsedTemp = r.temperature !== null && r.temperature !== undefined
                ? parseFloat(r.temperature)
                : null;
            const intimacyDetails = parseJsonObjectSafe(r.intimacy_details);
            const dischargeDetails = parseJsonObjectSafe(r.discharge_details);
            const lifestyle = parseJsonObjectSafe(r.lifestyle);
            const base = {
                ...r,
                temperature: Number.isFinite(parsedTemp) ? parsedTemp : null,
                pain_meds: Boolean(r.pain_meds),
                spotting: Boolean(r.spotting),
                intimacy_details: intimacyDetails,
                discharge_details: dischargeDetails,
                digestion: parseJsonArraySafe(r.digestion),
                supplements: parseJsonArraySafe(r.supplements),
                lifestyle,
            };
            if (!ownerCtx.isOwner && ownerCtx.shareLevel === 'detailed') {
                const activity = ownerCtx.shareIntimacyWithPartner ? resolveIntimacyActivity(base) : null;
                return {
                    ...base,
                    flow_intent: null,
                    flow_source: 'user',
                    flow_color: null,
                    cervical_mucus: null,
                    temperature: null,
                    lh_test: null,
                    contraceptive: null,
                    pill_status: null,
                    discharge_details: {},
                    hcg_test: null,
                    digestion: [],
                    supplements: [],
                    lifestyle: {},
                    spotting: false,
                    pain_meds: false,
                    notes: '',
                    intimacy: activity,
                    intimacy_details: activity ? { activity } : {},
                };
            }
            return base;
        });

        return res.json({
            success: true,
            logs: normalizedLogs,
        });
    } catch (err) {
        logger.error('Error in getDailyLogs:', err);
        return res.status(500).json({ error: 'Không lấy được nhật ký triệu chứng' });
    }
}

/**
 * POST /api/couple/period/log
 */
async function upsertDailyLog(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if (!ownerCtx.isOwner) {
            return res.status(403).json({ error: 'Chỉ bạn nữ mới có quyền ghi nhật ký chu kỳ' });
        }

        const {
            logDate: rawLogDate,
            log_date,
            flowLevel: rawFlowLevel,
            flow_level,
            painLevel: rawPainLevel,
            pain_level,
            moods = [],
            symptoms = [],
            cervicalMucus: rawCervicalMucus,
            cervical_mucus,
            temperature = null,
            lhTest: rawLhTest,
            lh_test,
            intimacy = null,
            contraceptive = null,
            painMeds: rawPainMeds,
            pain_meds,
            spotting: rawSpotting,
            spotting,
            flowColor: rawFlowColor,
            flow_color,
            intimacyDetails: rawIntimacyDetails,
            intimacy_details,
            pillStatus: rawPillStatus,
            pill_status,
            dischargeDetails: rawDischargeDetails,
            discharge_details,
            hcgTest: rawHcgTest,
            hcg_test,
            digestion: rawDigestion,
            supplements: rawSupplements,
            lifestyle: rawLifestyle,
            notes = '',
            flowIntent: rawFlowIntent,
            flow_intent,
            confirmNewCycle,
        } = req.body || {};

        const requestedIntentRaw = rawFlowIntent ?? flow_intent ?? (confirmNewCycle === true ? 'new_cycle' : null);
        const requestedFlowIntent = ['new_cycle', 'extend', 'midcycle'].includes(requestedIntentRaw)
            ? requestedIntentRaw
            : null;

        const logDate = rawLogDate ?? log_date;
        const flowLevel = rawFlowLevel ?? flow_level ?? 0;
        const painLevel = rawPainLevel ?? pain_level ?? 0;
        let cervicalMucus = rawCervicalMucus ?? cervical_mucus ?? null;
        if (cervicalMucus !== null && cervicalMucus !== undefined) {
            cervicalMucus = String(cervicalMucus).trim().slice(0, 50) || null;
        }
        const allowedLh = ['negative', 'positive', 'peak'];
        const lhCandidate = String(rawLhTest ?? lh_test ?? '').trim();
        const lhTest = allowedLh.includes(lhCandidate) ? lhCandidate : null;
        const supplements = parseJsonArraySafe(rawSupplements).slice(0, 24);
        const digestion = parseJsonArraySafe(rawDigestion).slice(0, 24);
        const isPainMeds = Boolean(rawPainMeds ?? pain_meds) || supplements.includes('Giảm đau');
        const isSpotting = Boolean(rawSpotting ?? spotting);

        const allowedFlowColors = ['bright_red', 'dark_red', 'brown', 'pink', 'clots'];
        const flowColorCandidate = String(rawFlowColor ?? flow_color ?? '').trim();
        const flowColor = allowedFlowColors.includes(flowColorCandidate) ? flowColorCandidate : null;

        const allowedPillStatuses = ['taken', 'late', 'missed', 'double_dose'];
        const pillStatusCandidate = String(rawPillStatus ?? pill_status ?? '').trim();
        const pillStatus = allowedPillStatuses.includes(pillStatusCandidate) ? pillStatusCandidate : null;

        const allowedHcg = ['negative', 'faint_positive', 'positive'];
        const hcgCandidate = String(rawHcgTest ?? hcg_test ?? '').trim();
        const hcgTest = allowedHcg.includes(hcgCandidate) ? hcgCandidate : null;

        const parsedDate = normalizeYMD(logDate);
        if (!parsedDate) {
            return res.status(400).json({ error: 'Ngày ghi nhận không hợp lệ' });
        }

        const flow = clampInt(flowLevel, 0, 4, 0);
        const pain = clampInt(painLevel, 0, 4, 0);
        const tempRaw = temperature !== null && temperature !== undefined && temperature !== ''
            ? parseFloat(temperature)
            : NaN;
        const temp = Number.isFinite(tempRaw) && tempRaw >= 35.0 && tempRaw <= 41.0 ? tempRaw : null;

        const incomingIntimacyObj = parseJsonObjectSafe(rawIntimacyDetails ?? intimacy_details);
        let normalizedIntimacy = null;
        const activityRaw = incomingIntimacyObj.activity ?? intimacy;
        if (typeof activityRaw === 'string' && activityRaw.trim().length > 0 && activityRaw !== 'none' && activityRaw !== 'false') {
            normalizedIntimacy = activityRaw.trim().slice(0, 20);
        } else if (activityRaw === true) {
            normalizedIntimacy = contraceptive ? 'protected' : 'unprotected';
        }

        let normalizedContraceptive = null;
        const protectionRaw = incomingIntimacyObj.protectionMethod ?? contraceptive;
        if (typeof protectionRaw === 'string' && protectionRaw.trim().length > 0 && protectionRaw !== 'none' && protectionRaw !== 'false') {
            normalizedContraceptive = protectionRaw.trim().slice(0, 50);
        } else if (protectionRaw === true) {
            normalizedContraceptive = 'protected';
        }

        const intimacyDetails = {};
        if (normalizedIntimacy) intimacyDetails.activity = normalizedIntimacy;
        if (['high', 'normal', 'low'].includes(incomingIntimacyObj.libido)) {
            intimacyDetails.libido = incomingIntimacyObj.libido;
        }
        if (typeof incomingIntimacyObj.orgasm === 'boolean') {
            intimacyDetails.orgasm = incomingIntimacyObj.orgasm;
        }
        if (typeof incomingIntimacyObj.painDuringSex === 'boolean') {
            intimacyDetails.painDuringSex = incomingIntimacyObj.painDuringSex;
        }
        if (normalizedContraceptive) {
            intimacyDetails.protectionMethod = normalizedContraceptive;
        }

        const incomingDischarge = parseJsonObjectSafe(rawDischargeDetails ?? discharge_details);
        const dischargeType = String(incomingDischarge.type || cervicalMucus || '').trim().slice(0, 32);
        const abnormalDischargeTypes = ['clumpy_white', 'gray_odorous'];
        const dischargeDetails = dischargeType
            ? {
                type: dischargeType,
                abnormal: Boolean(incomingDischarge.abnormal) || abnormalDischargeTypes.includes(dischargeType),
            }
            : {};
        if (!cervicalMucus && dischargeType) {
            cervicalMucus = dischargeType;
        }

        const incomingLifestyle = parseJsonObjectSafe(rawLifestyle);
        const lifestyle = {};
        if (incomingLifestyle.waterGlasses !== undefined && incomingLifestyle.waterGlasses !== null) {
            lifestyle.waterGlasses = clampInt(incomingLifestyle.waterGlasses, 0, 20, 0);
        }
        if (incomingLifestyle.sleepHours !== undefined && incomingLifestyle.sleepHours !== null) {
            const sh = parseFloat(incomingLifestyle.sleepHours);
            if (Number.isFinite(sh) && sh >= 0 && sh <= 24) lifestyle.sleepHours = Number(sh.toFixed(1));
        }
        if (incomingLifestyle.weightKg !== undefined && incomingLifestyle.weightKg !== null) {
            const w = parseFloat(incomingLifestyle.weightKg);
            if (Number.isFinite(w) && w >= 25 && w <= 200) lifestyle.weightKg = Number(w.toFixed(1));
        }
        if (typeof incomingLifestyle.exercise === 'string' && incomingLifestyle.exercise.trim()) {
            lifestyle.exercise = incomingLifestyle.exercise.trim().slice(0, 32);
        }
        if (Array.isArray(incomingLifestyle.triggers) && incomingLifestyle.triggers.length > 0) {
            lifestyle.triggers = incomingLifestyle.triggers.map(t => String(t).trim()).filter(Boolean).slice(0, 8);
        }

        const { todayYmd, tzOffset } = resolveTodayYmd(req, ownerCtx.tzOffsetMinutes);
        const cleanNotes = String(notes ?? '').slice(0, 1000);
        const safeMoods = Array.isArray(moods) ? moods.map(m => String(m).trim()).filter(Boolean).slice(0, 24) : [];
        const safeSymptoms = Array.isArray(symptoms) ? symptoms.map(s => String(s).trim()).filter(Boolean).slice(0, 24) : [];

        const txLogResult = await withPeriodTx(pool, coupleRoomId, async (client) => {
            const existingRowRes = await client.query(
                `SELECT flow_level, flow_intent FROM couple_period_daily_logs
                 WHERE couple_room_id = $1 AND log_date = $2`,
                [coupleRoomId, parsedDate]
            );
            const prevFlow = parseInt(existingRowRes.rows[0]?.flow_level ?? 0, 10) || 0;
            const prevIntent = existingRowRes.rows[0]?.flow_intent || null;

            // Preserve previously confirmed intent unless user explicitly overrides or clears flow to 0
            let nextFlowIntent = null;
            if (flow > 0) {
                nextFlowIntent = requestedFlowIntent ?? prevIntent;
                if (nextFlowIntent === 'new_cycle') {
                    const nearCycleRes = await client.query(
                        `SELECT start_date::text as start_date FROM couple_period_cycles
                         WHERE couple_room_id = $1 AND start_date <> $2::date
                           AND ABS($2::date - start_date) < $3
                         LIMIT 1`,
                        [coupleRoomId, parsedDate, PERIOD_THRESHOLDS.STORE_MIN_CYCLE]
                    );
                    if (nearCycleRes.rows.length > 0 && requestedFlowIntent === 'new_cycle') {
                        return {
                            errorStatus: 400,
                            errorMsg: `Hai chu kỳ liên tiếp phải cách nhau ít nhất ${PERIOD_THRESHOLDS.STORE_MIN_CYCLE} ngày`,
                        };
                    }
                    if (nearCycleRes.rows.length > 0) {
                        nextFlowIntent = null;
                    }
                }
            }

            const result = await client.query(
                `INSERT INTO couple_period_daily_logs
                 (couple_room_id, log_date, flow_level, flow_intent, flow_source, pain_level, moods, symptoms, cervical_mucus, temperature, lh_test, intimacy, contraceptive, pain_meds, spotting, flow_color, intimacy_details, pill_status, discharge_details, hcg_test, digestion, supplements, lifestyle, notes, created_by, updated_at)
                 VALUES ($1, $2, $3, $4, 'user', $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18::jsonb, $19, $20::jsonb, $21::jsonb, $22::jsonb, $23, $24, NOW())
                 ON CONFLICT (couple_room_id, log_date)
                 DO UPDATE SET
                    flow_level = EXCLUDED.flow_level,
                    flow_intent = EXCLUDED.flow_intent,
                    flow_source = 'user',
                    pain_level = EXCLUDED.pain_level,
                    moods = EXCLUDED.moods,
                    symptoms = EXCLUDED.symptoms,
                    cervical_mucus = EXCLUDED.cervical_mucus,
                    temperature = EXCLUDED.temperature,
                    lh_test = EXCLUDED.lh_test,
                    intimacy = EXCLUDED.intimacy,
                    contraceptive = EXCLUDED.contraceptive,
                    pain_meds = EXCLUDED.pain_meds,
                    spotting = EXCLUDED.spotting,
                    flow_color = EXCLUDED.flow_color,
                    intimacy_details = EXCLUDED.intimacy_details,
                    pill_status = EXCLUDED.pill_status,
                    discharge_details = EXCLUDED.discharge_details,
                    hcg_test = EXCLUDED.hcg_test,
                    digestion = EXCLUDED.digestion,
                    supplements = EXCLUDED.supplements,
                    lifestyle = EXCLUDED.lifestyle,
                    notes = EXCLUDED.notes,
                    created_by = EXCLUDED.created_by,
                    updated_at = NOW()
                 RETURNING id, log_date::text as log_date, flow_level, flow_intent, flow_source,
                           pain_level, moods, symptoms,
                           cervical_mucus, temperature, lh_test, intimacy, contraceptive, pain_meds, spotting,
                           flow_color, intimacy_details, pill_status, discharge_details, hcg_test, digestion, supplements, lifestyle,
                           notes, updated_at`,
                [
                    coupleRoomId,
                    parsedDate,
                    flow,
                    nextFlowIntent,
                    pain,
                    JSON.stringify(safeMoods),
                    JSON.stringify(safeSymptoms),
                    cervicalMucus || null,
                    temp,
                    lhTest || null,
                    normalizedIntimacy,
                    normalizedContraceptive,
                    isPainMeds,
                    isSpotting,
                    flowColor,
                    JSON.stringify(intimacyDetails),
                    pillStatus,
                    JSON.stringify(dischargeDetails),
                    hcgTest,
                    JSON.stringify(digestion),
                    JSON.stringify(supplements),
                    JSON.stringify(lifestyle),
                    cleanNotes,
                    userId,
                ]
            );

            const rawSaved = result.rows[0];
            const logObj = {
                ...rawSaved,
                temperature: rawSaved.temperature !== null && rawSaved.temperature !== undefined
                    ? parseFloat(rawSaved.temperature)
                    : null,
                pain_meds: Boolean(rawSaved.pain_meds),
                spotting: Boolean(rawSaved.spotting),
            };

            // Only rebuild cycles when bleeding state or flow intent actually changed!
            let rebuiltResult = null;
            if (flow > 0) {
                await client.query(
                    `UPDATE couple_period_settings
                     SET late_snooze_until = NULL, updated_at = NOW()
                     WHERE couple_room_id = $1 AND late_snooze_until IS NOT NULL`,
                    [coupleRoomId]
                );
            }
            if (flow === 0 && prevFlow > 0) {
                await client.query(
                    `UPDATE couple_period_cycles
                     SET end_source = 'open', end_date = NULL, updated_at = NOW()
                     WHERE couple_room_id = $1 AND end_source = 'manual' AND end_date = $2::date`,
                    [coupleRoomId, parsedDate]
                );
            }
            if (flow !== prevFlow || nextFlowIntent !== prevIntent) {
                rebuiltResult = await rebuildCyclesFromLogs(client, coupleRoomId, userId, todayYmd);
            }
            const pending = rebuiltResult?.pendingFlowConfirmations?.find(p => p.date === parsedDate) || null;
            const autoNewCycle = Boolean(
                rebuiltResult &&
                flow > 0 &&
                prevFlow === 0 &&
                !nextFlowIntent &&
                !pending &&
                rebuiltResult.addedCycleStarts?.includes(parsedDate)
            );
            return { savedLog: logObj, pendingForDate: pending, autoNewCycle, rebuilt: rebuiltResult };
        });

        if (txLogResult?.errorStatus) {
            return res.status(txLogResult.errorStatus).json({ error: txLogResult.errorMsg });
        }
        const { savedLog, pendingForDate, autoNewCycle, rebuilt } = txLogResult;

        // Privacy-safe socket emit: full log goes ONLY to female owner; partner receives neutral sync ping (never in private mode!)
        try {
            const io = getIO();
            if (io) {
                io.to(`user:${userId}`).emit('period:log_updated', savedLog);
            }
        } catch (wsErr) {
            logger.warn('Socket broadcast failed for period:log_updated:', wsErr);
        }
        emitPartnerPeriodSync(coupleRoomId, userId, ownerCtx);

        const responseBody = {
            success: true,
            log: savedLog,
            needsCycleConfirmation: Boolean(pendingForDate),
            pendingFlow: pendingForDate,
            autoNewCycle,
            autoNewCycleDate: autoNewCycle ? parsedDate : null,
            daysSinceLastStart: pendingForDate ? pendingForDate.dayIndex - 1 : null,
        };
        if (rebuilt) {
            responseBody.lastPeriodDate = rebuilt.lastPeriodDate;
            responseBody.tzOffsetMinutes = tzOffset;
        }
        return res.json(responseBody);
    } catch (err) {
        logger.error('Error in upsertDailyLog:', err);
        return res.status(500).json({ error: 'Không lưu được nhật ký triệu chứng' });
    }
}

/**
 * POST /api/couple/period/log/resolve-flow
 * Persists user's explicit intent for a flagged bleeding day ('new_cycle' | 'extend' | 'midcycle').
 */
async function resolvePendingFlow(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if (!ownerCtx.isOwner) {
            return res.status(403).json({ error: 'Chỉ bạn nữ mới có quyền xác nhận ngày kinh' });
        }

        const dateStr = normalizeYMD(req.body?.date ?? req.body?.logDate);
        const intent = String(req.body?.intent ?? req.body?.flowIntent ?? '').trim();
        if (!dateStr || !['new_cycle', 'extend', 'midcycle'].includes(intent)) {
            return res.status(400).json({ error: 'Thông tin xác nhận ngày ra máu không hợp lệ' });
        }

        const { todayYmd, tzOffset } = resolveTodayYmd(req, 420);

        const txOut = await withPeriodTx(pool, coupleRoomId, async (client) => {
            // Guard INSIDE advisory-locked transaction: disallow 'new_cycle' when prev cycle length < STORE_MIN_CYCLE (15 days)
            if (intent === 'new_cycle') {
                const prevCycleRes = await client.query(
                    `SELECT start_date::text as start_date FROM couple_period_cycles
                     WHERE couple_room_id = $1 AND start_date < $2::date
                     ORDER BY start_date DESC LIMIT 1`,
                    [coupleRoomId, dateStr]
                );
                if (prevCycleRes.rows.length > 0) {
                    const gapFromPrevStart = diffDaysYMD(prevCycleRes.rows[0].start_date, dateStr);
                    if (gapFromPrevStart < PERIOD_THRESHOLDS.STORE_MIN_CYCLE) {
                        return {
                            errorStatus: 400,
                            errorMsg: `Cách ngày đầu kỳ trước ${gapFromPrevStart} ngày (< ${PERIOD_THRESHOLDS.STORE_MIN_CYCLE} ngày), không thể tách thành chu kỳ mới`,
                        };
                    }
                }
            }

            await client.query(
                `INSERT INTO couple_period_daily_logs (
                    couple_room_id, log_date, flow_level, flow_intent, flow_source, created_by, updated_at
                 )
                 VALUES ($1, $2, 2, $3, 'user', $4, NOW())
                 ON CONFLICT (couple_room_id, log_date)
                 DO UPDATE SET
                    flow_level = CASE WHEN $3 = 'midcycle' THEN GREATEST(couple_period_daily_logs.flow_level, 1) ELSE GREATEST(couple_period_daily_logs.flow_level, 2) END,
                    flow_intent = $3,
                    flow_source = 'user',
                    updated_at = NOW()`,
                [coupleRoomId, dateStr, intent, userId]
            );
            await rebuildCyclesFromLogs(client, coupleRoomId, userId, todayYmd);
            return { ok: true };
        });

        if (txOut?.errorStatus) {
            return res.status(txOut.errorStatus).json({ error: txOut.errorMsg });
        }

        const snapshot = await buildPeriodSnapshot(pool, coupleRoomId, userId, hasExplicitTzParam(req) ? tzOffset : null, hasExplicitClockParam(req) ? todayYmd : null);

        try {
            const io = getIO();
            if (io) {
                io.to(`user:${userId}`).emit('period:cycles_updated', {
                    action: 'flow_resolved',
                    date: dateStr,
                    intent,
                });
            }
        } catch (err) {
            logger.warn('[Period] Socket emit skipped:', err.message);
        }
        emitPartnerPeriodSync(coupleRoomId, userId, ownerCtx);

        return res.json({ success: true, period: snapshot });
    } catch (err) {
        logger.error('Error in resolvePendingFlow:', err);
        return res.status(500).json({ error: 'Không thể lưu xác nhận ngày ra máu' });
    }
}

/**
 * DELETE /api/couple/period/log/:date
 */
async function deleteDailyLog(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if (!ownerCtx.isOwner) {
            return res.status(403).json({ error: 'Chỉ bạn nữ mới có quyền xóa nhật ký chu kỳ' });
        }

        const parsedDate = normalizeYMD(req.params.date);
        if (!parsedDate) {
            return res.status(400).json({ error: 'Ngày không hợp lệ' });
        }

        const { todayYmd } = resolveTodayYmd(req, ownerCtx.tzOffsetMinutes);
        await withPeriodTx(pool, coupleRoomId, async (client) => {
            await client.query(
                `DELETE FROM couple_period_daily_logs WHERE couple_room_id = $1 AND log_date = $2`,
                [coupleRoomId, parsedDate]
            );
            await client.query(
                `UPDATE couple_period_cycles
                 SET end_source = 'open', end_date = NULL, updated_at = NOW()
                 WHERE couple_room_id = $1 AND end_source = 'manual' AND end_date = $2::date`,
                [coupleRoomId, parsedDate]
            );
            await rebuildCyclesFromLogs(client, coupleRoomId, userId, todayYmd);
        });

        try {
            const io = getIO();
            if (io) {
                io.to(`user:${userId}`).emit('period:log_deleted', { logDate: parsedDate });
            }
        } catch (err) {
            logger.warn('[Period] Socket emit skipped:', err.message);
        }
        emitPartnerPeriodSync(coupleRoomId, userId, ownerCtx);

        return res.json({ success: true, logDate: parsedDate });
    } catch (err) {
        logger.error('Error in deleteDailyLog:', err);
        return res.status(500).json({ error: 'Không xóa được nhật ký' });
    }
}

/**
 * GET /api/couple/period/cycles
 */
async function getCycleHistory(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const currentUserId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, currentUserId);
        if (!ownerCtx.isOwner && (ownerCtx.shareLevel === 'private' || ownerCtx.hiddenForRoom)) {
            return res.json({ success: true, hidden: true, stats: null });
        }

        const settingsRes = await pool.query(
            `SELECT cycle_length, period_duration FROM couple_period_settings WHERE couple_room_id = $1`,
            [coupleRoomId]
        );
        const baseCycle = settingsRes.rows[0]?.cycle_length || 28;
        const baseDur = settingsRes.rows[0]?.period_duration || 5;

        const rawStats = await computeCycleStats(pool, coupleRoomId, baseCycle, baseDur);
        const stats = ownerCtx.isOwner
            ? rawStats
            : scrubCycleStatsForViewer(rawStats, { stripAssessment: ownerCtx.shareLevel === 'gentle' });

        return res.json({
            success: true,
            stats,
        });
    } catch (err) {
        logger.error('Error in getCycleHistory:', err);
        return res.status(500).json({ error: 'Không lấy được lịch sử chu kỳ' });
    }
}

/**
 * POST /api/couple/period/cycle/start
 */
async function toggleCycleStart(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if (!ownerCtx.isOwner) {
            return res.status(403).json({ error: 'Chỉ bạn nữ mới có quyền cập nhật ngày kinh' });
        }

        const { startDate: rawStartDate, start_date } = req.body || {};
        const dateStr = normalizeYMD(rawStartDate ?? start_date);
        if (!dateStr) {
            return res.status(400).json({ error: 'Ngày bắt đầu không hợp lệ' });
        }

        const { todayYmd } = resolveTodayYmd(req, ownerCtx.tzOffsetMinutes);

        const txStart = await withPeriodTx(pool, coupleRoomId, async (client) => {
            const existing = await client.query(
                `SELECT id, start_date::text as start_date, end_date::text as end_date
                 FROM couple_period_cycles WHERE couple_room_id = $1 AND start_date = $2`,
                [coupleRoomId, dateStr]
            );

            let active = false;
            if (existing.rows.length > 0) {
                // Undo start: clear flow_level & flow_intent on this cycle's bounded bleeding span
                // (preserving symptoms/moods and unrelated midcycle logs!) so open cycles don't resurrect at day 2.
                const cycleRow = existing.rows[0];
                const spanEnd = await resolveCycleClearSpanEnd(
                    client,
                    coupleRoomId,
                    cycleRow.start_date,
                    cycleRow.end_date
                );
                await client.query(
                    `UPDATE couple_period_daily_logs
                     SET flow_level = 0, flow_intent = NULL, updated_at = NOW()
                     WHERE couple_room_id = $1
                       AND log_date >= $2::date
                       AND log_date <= $3::date
                       AND flow_level > 0
                       AND (flow_intent IS NULL OR flow_intent <> 'midcycle')`,
                    [coupleRoomId, cycleRow.start_date, spanEnd]
                );
                active = false;
            } else {
                const nearCycleRes = await client.query(
                    `SELECT start_date::text as start_date FROM couple_period_cycles
                     WHERE couple_room_id = $1 AND ABS($2::date - start_date) < $3
                     LIMIT 1`,
                    [coupleRoomId, dateStr, PERIOD_THRESHOLDS.STORE_MIN_CYCLE]
                );
                if (nearCycleRes.rows.length > 0) {
                    return {
                        errorStatus: 400,
                        errorMsg: `Hai chu kỳ liên tiếp phải cách nhau ít nhất ${PERIOD_THRESHOLDS.STORE_MIN_CYCLE} ngày`,
                    };
                }
                // Explicit user action via "Mark cycle start" button records flow_intent = 'new_cycle'
                await client.query(
                    `INSERT INTO couple_period_daily_logs (
                        couple_room_id, log_date, flow_level, flow_intent, flow_source, created_by, updated_at
                     )
                     VALUES ($1, $2, 2, 'new_cycle', 'user', $3, NOW())
                     ON CONFLICT (couple_room_id, log_date)
                     DO UPDATE SET
                        flow_level = GREATEST(couple_period_daily_logs.flow_level, 2),
                        flow_intent = 'new_cycle',
                        flow_source = 'user',
                        updated_at = NOW()`,
                    [coupleRoomId, dateStr, userId]
                );
                active = true;
                await client.query(
                    `UPDATE couple_period_settings
                     SET late_snooze_until = NULL, updated_at = NOW()
                     WHERE couple_room_id = $1 AND late_snooze_until IS NOT NULL`,
                    [coupleRoomId]
                );
            }

            await rebuildCyclesFromLogs(client, coupleRoomId, userId, todayYmd);
            return { active };
        });

        if (txStart?.errorStatus) {
            return res.status(txStart.errorStatus).json({ error: txStart.errorMsg });
        }
        const isActive = txStart.active;

        const settingsRes = await pool.query(
            `SELECT cycle_length, period_duration FROM couple_period_settings WHERE couple_room_id = $1`,
            [coupleRoomId]
        );
        const stats = await computeCycleStats(
            pool,
            coupleRoomId,
            settingsRes.rows[0]?.cycle_length || 28,
            settingsRes.rows[0]?.period_duration || 5
        );

        try {
            const io = getIO();
            if (io) {
                io.to(`user:${userId}`).emit('period:cycles_updated', {
                    action: isActive ? 'added' : 'removed',
                    date: dateStr,
                });
            }
        } catch (err) {
            logger.warn('[Period] Socket emit skipped:', err.message);
        }
        emitPartnerPeriodSync(coupleRoomId, userId, ownerCtx);

        return res.json({
            success: true,
            active: isActive,
            date: dateStr,
            stats,
        });
    } catch (err) {
        logger.error('Error in toggleCycleStart:', err);
        return res.status(500).json({ error: 'Không thể cập nhật ngày bắt đầu chu kỳ' });
    }
}

/**
 * POST /api/couple/period/cycle/end
 */
async function toggleCycleEnd(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if (!ownerCtx.isOwner) {
            return res.status(403).json({ error: 'Chỉ bạn nữ mới có quyền cập nhật ngày kết thúc kỳ' });
        }

        const { endDate: rawEndDate, end_date, cycleId: rawCycleId, cycle_id } = req.body || {};
        const dateStr = normalizeYMD(rawEndDate ?? end_date);
        const cycleId = rawCycleId ?? cycle_id;
        if (!dateStr) {
            return res.status(400).json({ error: 'Ngày kết thúc không hợp lệ' });
        }
        if (cycleId !== undefined && cycleId !== null && String(cycleId).trim() !== '' && !UUID_RE.test(String(cycleId).trim())) {
            return res.status(400).json({ error: 'Mã chu kỳ không hợp lệ' });
        }

        const { todayYmd } = resolveTodayYmd(req, ownerCtx.tzOffsetMinutes);

        const txOut = await withPeriodTx(pool, coupleRoomId, async (client) => {
            let targetCycleId = cycleId;
            if (!targetCycleId) {
                const cRes = await client.query(
                    `SELECT id, start_date::text as start_date FROM couple_period_cycles
                     WHERE couple_room_id = $1 AND start_date <= $2
                     ORDER BY start_date DESC LIMIT 1`,
                    [coupleRoomId, dateStr]
                );
                if (cRes.rows.length > 0) {
                    targetCycleId = cRes.rows[0].id;
                }
            }

            if (!targetCycleId) {
                return { errorStatus: 404, errorMsg: 'Không tìm thấy chu kỳ tương ứng' };
            }

            const cycleRes = await client.query(
                `SELECT start_date::text as start_date, end_date::text as end_date, end_source
                 FROM couple_period_cycles
                 WHERE id = $1 AND couple_room_id = $2`,
                [targetCycleId, coupleRoomId]
            );
            if (!cycleRes.rows.length) {
                return { errorStatus: 404, errorMsg: 'Không tìm thấy chu kỳ thuộc phòng đôi của bạn' };
            }
            const cycle = cycleRes.rows[0];
            const duration = diffDaysYMD(cycle.start_date, dateStr) + 1;
            if (duration < 1 || duration > PERIOD_THRESHOLDS.MAX_PERIOD_DURATION) {
                return {
                    errorStatus: 400,
                    errorMsg: `Ngày kết thúc kỳ phải nằm trong khoảng 1–${PERIOD_THRESHOLDS.MAX_PERIOD_DURATION} ngày kể từ ngày bắt đầu`,
                };
            }

            const isAlreadyManualEnd = (cycle.end_date === dateStr && cycle.end_source === 'manual');
            const newEndDate = isAlreadyManualEnd ? null : dateStr;
            const newEndSource = isAlreadyManualEnd ? 'open' : 'manual';
            const newDuration = isAlreadyManualEnd ? null : duration;
            const newReliable = !isAlreadyManualEnd;

            await client.query(
                `UPDATE couple_period_cycles
                 SET end_date = $2,
                     end_source = $3,
                     period_duration = $4,
                     duration_reliable = $5,
                     updated_at = NOW()
                 WHERE id = $1 AND couple_room_id = $6`,
                [targetCycleId, newEndDate, newEndSource, newDuration, newReliable, coupleRoomId]
            );

            await rebuildCyclesFromLogs(client, coupleRoomId, userId, todayYmd);
            return {
                targetCycleId,
                isAlreadyManualEnd,
                newEndDate,
                newDuration,
            };
        });

        if (txOut.errorStatus) {
            return res.status(txOut.errorStatus).json({ error: txOut.errorMsg });
        }

        const { targetCycleId, isAlreadyManualEnd, newEndDate, newDuration } = txOut;
        const settingsRes = await pool.query(
            `SELECT cycle_length, period_duration FROM couple_period_settings WHERE couple_room_id = $1`,
            [coupleRoomId]
        );
        const stats = await computeCycleStats(
            pool,
            coupleRoomId,
            settingsRes.rows[0]?.cycle_length || 28,
            settingsRes.rows[0]?.period_duration || 5
        );

        try {
            const io = getIO();
            if (io) {
                io.to(`user:${userId}`).emit('period:cycles_updated', {
                    action: 'updated',
                    cycleId: targetCycleId,
                    endDate: newEndDate,
                });
            }
        } catch (err) {
            logger.warn('[Period] Socket emit skipped:', err.message);
        }
        emitPartnerPeriodSync(coupleRoomId, userId, ownerCtx);

        return res.json({
            success: true,
            active: !isAlreadyManualEnd,
            endDate: newEndDate,
            periodDuration: newDuration,
            stats,
        });
    } catch (err) {
        logger.error('Error in toggleCycleEnd:', err);
        return res.status(500).json({ error: 'Không thể cập nhật ngày kết thúc kỳ' });
    }
}

/**
 * POST /api/couple/period/cycles/bulk
 * Flo-style multi-day period editor: adds/removes bleeding dates & re-clusters cycles cleanly.
 */
async function bulkEditPeriodDays(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }

        const rawAdd = req.body?.addDates ?? req.body?.add_dates;
        const rawRemove = req.body?.removeDates ?? req.body?.remove_dates;
        if (rawAdd !== undefined && rawAdd !== null && !Array.isArray(rawAdd)) {
            return res.status(400).json({ error: 'Danh sách addDates phải là mảng ngày YYYY-MM-DD' });
        }
        if (rawRemove !== undefined && rawRemove !== null && !Array.isArray(rawRemove)) {
            return res.status(400).json({ error: 'Danh sách removeDates phải là mảng ngày YYYY-MM-DD' });
        }
        if (((rawAdd?.length || 0) + (rawRemove?.length || 0)) > 90) {
            return res.status(400).json({ error: 'Mỗi lần chỉ được chỉnh sửa tối đa 90 ngày' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if (!ownerCtx.isOwner) {
            return res.status(403).json({ error: 'Chỉ bạn nữ mới có quyền chỉnh sửa ngày kinh' });
        }

        const addDates = Array.from(
            new Set((rawAdd || []).map(normalizeYMD).filter(Boolean))
        );
        const removeDates = Array.from(
            new Set((rawRemove || []).map(normalizeYMD).filter(Boolean))
        );

        if (addDates.length === 0 && removeDates.length === 0) {
            return res.status(400).json({ error: 'Không có ngày nào thay đổi' });
        }

        const { todayYmd, tzOffset } = resolveTodayYmd(req, ownerCtx.tzOffsetMinutes);

        const rebuiltResult = await withPeriodTx(pool, coupleRoomId, async (client) => {
            // Amendment #4: Smartly auto-tag brand-new cycle starts (>= 15d after previous start)
            let autoNewStarts = new Set();
            if (addDates.length > 0) {
                const [existingLogsRes, existingCyclesRes] = await Promise.all([
                    client.query(
                        `SELECT log_date::text as log_date FROM couple_period_daily_logs
                         WHERE couple_room_id = $1 AND flow_level > 0`,
                        [coupleRoomId]
                    ),
                    client.query(
                        `SELECT start_date::text as start_date FROM couple_period_cycles
                         WHERE couple_room_id = $1 ORDER BY start_date ASC`,
                        [coupleRoomId]
                    ),
                ]);
                const removeSet = new Set(removeDates);
                const remainingExistingFlows = existingLogsRes.rows
                    .map(r => r.log_date)
                    .filter(d => !removeSet.has(d));
                const remainingStarts = existingCyclesRes.rows
                    .map(r => r.start_date)
                    .filter(d => !removeSet.has(d));
                autoNewStarts = new Set(
                    tagNewClusterStarts(addDates, remainingExistingFlows, remainingStarts)
                );

                // If user prepended bleeding days 1..3 days immediately before an existing 'new_cycle' day,
                // clear the old 'new_cycle' tag so the cycle start shifts smoothly to the newly prepended day!
                for (const d of addDates) {
                    await client.query(
                        `UPDATE couple_period_daily_logs
                         SET flow_intent = NULL, updated_at = NOW()
                         WHERE couple_room_id = $1
                           AND log_date > $2::date
                           AND log_date <= ($2::date + INTERVAL '3 days')
                           AND flow_intent = 'new_cycle'`,
                        [coupleRoomId, d]
                    );
                }
            }

            for (const d of addDates) {
                const autoIntent = autoNewStarts.has(d) ? 'new_cycle' : null;
                await client.query(
                    `INSERT INTO couple_period_daily_logs (
                        couple_room_id, log_date, flow_level, flow_intent, flow_source, created_by, updated_at
                     )
                     VALUES ($1, $2, 2, $4, 'user', $3, NOW())
                     ON CONFLICT (couple_room_id, log_date)
                     DO UPDATE SET
                        flow_level = GREATEST(couple_period_daily_logs.flow_level, 2),
                        flow_intent = CASE
                            WHEN $4 IS NOT NULL THEN $4
                            WHEN couple_period_daily_logs.flow_intent = 'midcycle' THEN NULL
                            ELSE couple_period_daily_logs.flow_intent
                        END,
                        flow_source = 'user',
                        updated_at = NOW()`,
                    [coupleRoomId, d, userId, autoIntent]
                );
            }

            if (removeDates.length > 0) {
                // Strictly preserve symptoms, moods, intimacy logs!
                await client.query(
                    `UPDATE couple_period_daily_logs
                     SET flow_level = 0, flow_intent = NULL, updated_at = NOW()
                     WHERE couple_room_id = $1 AND log_date = ANY($2::date[])`,
                    [coupleRoomId, removeDates]
                );
                await client.query(
                    `UPDATE couple_period_cycles
                     SET end_source = 'open', end_date = NULL, updated_at = NOW()
                     WHERE couple_room_id = $1 AND end_source = 'manual' AND end_date = ANY($2::date[])`,
                    [coupleRoomId, removeDates]
                );
            }

            if (addDates.length > 0) {
                await client.query(
                    `UPDATE couple_period_settings
                     SET late_snooze_until = NULL, updated_at = NOW()
                     WHERE couple_room_id = $1 AND late_snooze_until IS NOT NULL`,
                    [coupleRoomId]
                );
            }

            return rebuildCyclesFromLogs(client, coupleRoomId, userId, todayYmd);
        });

        const snapshot = await buildPeriodSnapshot(
            pool,
            coupleRoomId,
            userId,
            hasExplicitTzParam(req) ? tzOffset : null,
            hasExplicitClockParam(req) ? todayYmd : null
        );

        try {
            const io = getIO();
            if (io) {
                io.to(`user:${userId}`).emit('period:cycles_updated', {
                    action: 'bulk_updated',
                });
            }
        } catch (err) {
            logger.warn('[Period] Socket emit skipped:', err.message);
        }
        emitPartnerPeriodSync(coupleRoomId, userId, ownerCtx);

        return res.json({
            success: true,
            period: snapshot,
            stats: snapshot.cycleStats,
            pendingFlowConfirmations: rebuiltResult?.pendingFlowConfirmations || [],
        });
    } catch (err) {
        logger.error('Error in bulkEditPeriodDays:', err);
        return res.status(500).json({ error: 'Không thể lưu chỉnh sửa nhiều ngày kinh' });
    }
}

/**
 * DELETE /api/couple/period/cycle/:id
 */
async function deleteCycle(req, res) {
    try {
        const pool = getPool();
        const coupleRoomId = req.coupleRoom?.id || req.user?.coupleRoomId;
        const userId = req.dbUser?.id || req.user?.id;
        const { id } = req.params;

        if (!coupleRoomId) {
            return res.status(400).json({ error: 'Chưa tham gia phòng đôi' });
        }
        if (!UUID_RE.test(String(id || '').trim())) {
            return res.status(400).json({ error: 'Mã chu kỳ không hợp lệ' });
        }

        await ensurePeriodTables(pool);
        const ownerCtx = await resolveFemaleOwnerContext(pool, coupleRoomId, userId);
        if (!ownerCtx.isOwner) {
            return res.status(403).json({ error: 'Chỉ bạn nữ mới có quyền xóa lịch sử chu kỳ' });
        }

        const { todayYmd } = resolveTodayYmd(req, ownerCtx.tzOffsetMinutes);
        await withPeriodTx(pool, coupleRoomId, async (client) => {
            const cRes = await client.query(
                `SELECT start_date::text as start_date, end_date::text as end_date
                 FROM couple_period_cycles
                 WHERE id = $1 AND couple_room_id = $2`,
                [id, coupleRoomId]
            );
            if (cRes.rows.length > 0) {
                const cyc = cRes.rows[0];
                const endSpan = await resolveCycleClearSpanEnd(
                    client,
                    coupleRoomId,
                    cyc.start_date,
                    cyc.end_date
                );
                // Clear flow logs for the deleted cycle (keep symptoms/moods & midcycle logs!) so rebuild won't resurrect it
                await client.query(
                    `UPDATE couple_period_daily_logs
                     SET flow_level = 0, flow_intent = NULL, updated_at = NOW()
                     WHERE couple_room_id = $1
                       AND log_date >= $2::date
                       AND log_date <= $3::date
                       AND flow_level > 0
                       AND (flow_intent IS NULL OR flow_intent <> 'midcycle')`,
                    [coupleRoomId, cyc.start_date, endSpan]
                );
            }
            await client.query(
                `DELETE FROM couple_period_cycles WHERE id = $1 AND couple_room_id = $2`,
                [id, coupleRoomId]
            );
            await rebuildCyclesFromLogs(client, coupleRoomId, userId, todayYmd);
        });

        const settingsRes = await pool.query(
            `SELECT cycle_length, period_duration FROM couple_period_settings WHERE couple_room_id = $1`,
            [coupleRoomId]
        );
        const stats = await computeCycleStats(
            pool,
            coupleRoomId,
            settingsRes.rows[0]?.cycle_length || 28,
            settingsRes.rows[0]?.period_duration || 5
        );

        try {
            const io = getIO();
            if (io) {
                io.to(`user:${userId}`).emit('period:cycles_updated', {
                    action: 'deleted',
                    cycleId: id,
                });
            }
        } catch (err) {
            logger.warn('[Period] Socket emit skipped:', err.message);
        }
        emitPartnerPeriodSync(coupleRoomId, userId, ownerCtx);

        return res.json({ success: true, stats });
    } catch (err) {
        logger.error('Error in deleteCycle:', err);
        return res.status(500).json({ error: 'Không thể xóa chu kỳ' });
    }
}

module.exports = {
    ensurePeriodTables,
    getPeriodData,
    updatePeriodSettings,
    updatePeriodReminders,
    updatePartnerPreferences,
    ackLocalReminders,
    snoozeLatePeriod,
    sendPeriodSOS,
    ackPeriodSOS,
    sendPeriodCare,
    sendPeriodCareThanks,
    setPeriodRole,
    loadRecentCareLoop,
    getDailyLogs,
    upsertDailyLog,
    resolvePendingFlow,
    deleteDailyLog,
    getCycleHistory,
    toggleCycleStart,
    toggleCycleEnd,
    bulkEditPeriodDays,
    deleteCycle,
    buildPeriodSnapshot,
    calculatePeriodStatus,
    computeCycleStats,
    evaluateFIGOHealth,
    detectBbtShift,
    groupPeriodDatesIntoCycles,
    computeSymptomPatterns,
    computeIntimacyAnalytics,
    buildClinicalAlerts,
    buildBbtSeries,
    buildCycleComparison,
    filterPeriodResponseForViewer,
    rebuildCyclesFromLogs,
    withPeriodTx,
    resolveTodayYmd,
    resolveCycleClearSpanEnd,
    normalizeYMD,
    diffDaysYMD,
    addDaysYMD,
    getLocalTodayYMD,
};
