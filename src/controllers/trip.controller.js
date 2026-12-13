const { query, transaction } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { getIO, isUserOnline } = require('../socket/socket.handler');
const { sendPushNotification } = require('../config/firebase');
const logger = require('../config/logger');
const { awardLoveCoins, REWARD_PRESETS } = require('../services/loveCoinReward.service');

const VALID_VIBES = new Set(['beach', 'mountain', 'city', 'staycation']);

// Explicit list columns omitting potentially large cover_image_base64 blob
const TRIP_PUBLIC_COLS = `
    tp.id, tp.couple_room_id, tp.added_by, tp.title, tp.location, tp.note,
    tp.planned_date::text AS planned_date,
    tp.end_date::text AS end_date,
    tp.planned_time, tp.trip_type, tp.travel_vibe, tp.duration_days,
    tp.budget_target, tp.fund_enabled, tp.shared_fund_a, tp.shared_fund_b,
    tp.fund_holder_user_id, tp.currency, tp.exchange_rate, tp.default_split_ratio_a,
    tp.memory_note, tp.rating, tp.is_done, tp.is_deleted,
    tp.packing_list, tp.packing_items, tp.date_stops,
    (tp.cover_image_base64 IS NOT NULL AND length(tp.cover_image_base64) > 0) AS has_cover_image,
    tp.created_at, tp.updated_at
`;

function extractDateOnly(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const m = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : trimmed;
}

function isEndBeforeStart(startDate, endDate) {
    const s = extractDateOnly(startDate);
    const e = extractDateOnly(endDate);
    if (!s || !e) return false;
    return e < s;
}

function sanitizeDateStops(raw) {
    if (!Array.isArray(raw)) return undefined;
    return raw
        .slice(0, 10)
        .map((st) => ({
            id: String(st?.id || uuidv4()).slice(0, 48),
            time: st?.time ? String(st.time).trim().slice(0, 8) : '',
            title: String(st?.title || '').trim().slice(0, 120),
            location: st?.location ? String(st.location).trim().slice(0, 255) : '',
            done: Boolean(st?.done),
        }))
        .filter((st) => st.title.length > 0);
}

// GET /api/trips?page=1&limit=20
async function list(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
        const offset = (page - 1) * limit;
        const isDoneParam = req.query.is_done;

        let where = 'WHERE tp.couple_room_id = $1 AND tp.is_deleted = FALSE';
        const params = [roomId];
        if (isDoneParam === 'true' || isDoneParam === 'false') {
            params.push(isDoneParam === 'true');
            where += ` AND tp.is_done = $${params.length}`;
        }

        const countResult = await query(
            `SELECT COUNT(*)::int AS total FROM trip_plans tp ${where}`,
            params
        );
        const total = countResult.rows[0].total;

        const listParams = [...params, limit, offset];
        const result = await query(
            `SELECT ${TRIP_PUBLIC_COLS},
                    u.display_name AS added_by_name,
                    COALESCE((
                        SELECT COUNT(*)::int
                        FROM trip_itinerary_items ti
                        WHERE ti.trip_id = tp.id AND ti.is_deleted = FALSE AND ti.day_index > 0
                    ), 0) AS itinerary_count,
                    COALESCE((
                        SELECT SUM(te.amount)::bigint
                        FROM trip_expenses te
                        WHERE te.trip_id = tp.id
                          AND te.is_deleted = FALSE
                          AND te.split_mode != 'settlement'
                    ), 0) AS total_spent
             FROM trip_plans tp
             JOIN users u ON tp.added_by = u.id
             ${where}
             ORDER BY tp.is_done ASC,
                      tp.planned_date ASC NULLS LAST,
                      tp.created_at DESC
             LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
            listParams
        );

        res.json({
            items: result.rows,
            count: result.rows.length,
            total,
            page,
            limit,
            total_pages: Math.ceil(total / limit),
        });
    } catch (err) {
        next(err);
    }
}

// POST /api/trips
async function create(req, res, next) {
    try {
        const room = req.coupleRoom;
        const roomId = room.id;
        const userId = req.dbUser.id;
        const {
            title,
            location,
            note,
            planned_date,
            end_date,
            planned_time,
            trip_type,
            travel_vibe,
            duration_days,
            budget_target,
            fund_enabled,
            fund_holder_user_id,
            date_stops,
        } = req.body;

        const plannedDateStr = extractDateOnly(planned_date);
        const endDateStr = extractDateOnly(end_date);
        if (isEndBeforeStart(plannedDateStr, endDateStr)) {
            return res.status(400).json({ error: 'Ngày về không được trước ngày khởi hành' });
        }

        const senderName = req.dbUser.display_name || 'Người thương';
        const safeVibe = VALID_VIBES.has(travel_vibe) ? travel_vibe : 'city';
        const parsedBudget =
            budget_target !== undefined && budget_target !== null && budget_target !== ''
                ? Math.max(0, Math.round(Number(budget_target)) || 0)
                : null;
        const safeDuration = Math.max(1, Math.min(30, parseInt(duration_days, 10) || 2));
        const safeFundHolder =
            fund_holder_user_id &&
            (fund_holder_user_id === room.user_a_id || fund_holder_user_id === room.user_b_id)
                ? fund_holder_user_id
                : null;
        const safeStops = sanitizeDateStops(date_stops) ?? [];

        const result = await query(
            `INSERT INTO trip_plans (
                id, couple_room_id, added_by, title, location, note,
                planned_date, end_date, planned_time, trip_type,
                travel_vibe, duration_days, budget_target, fund_enabled,
                fund_holder_user_id, date_stops
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8::date, $9, $10, $11, $12, $13, $14, $15, $16::jsonb)
             RETURNING id, couple_room_id, added_by, title, location, note,
                       planned_date::text AS planned_date,
                       end_date::text AS end_date,
                       planned_time, trip_type, travel_vibe, duration_days,
                       budget_target, fund_enabled, shared_fund_a, shared_fund_b,
                       fund_holder_user_id, currency, exchange_rate, default_split_ratio_a,
                       memory_note, rating, is_done, is_deleted,
                       packing_list, packing_items, date_stops,
                       FALSE AS has_cover_image, created_at, updated_at`,
            [
                uuidv4(),
                roomId,
                userId,
                String(title || '').trim().slice(0, 120),
                typeof location === 'string' ? location.trim().slice(0, 2000) : '',
                note || null,
                plannedDateStr,
                endDateStr,
                planned_time || null,
                trip_type === 'travel' ? 'travel' : 'date',
                safeVibe,
                safeDuration,
                parsedBudget,
                Boolean(fund_enabled),
                safeFundHolder,
                JSON.stringify(safeStops),
            ]
        );

        const createdItem = { ...result.rows[0], added_by_name: senderName };
        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('trip:sync', {
                action: 'create',
                item: createdItem,
            });
        }

        // FCM push cho đối phương nếu offline
        try {
            const partnerRes = await query(
                `SELECT u.id, u.fcm_token, u.display_name
                 FROM users u
                 JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                 WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active'
                 LIMIT 1`,
                [roomId, userId]
            );
            if (partnerRes.rows.length) {
                const partner = partnerRes.rows[0];
                if (!isUserOnline(partner.id) && partner.fcm_token) {
                    const isTravel = trip_type === 'travel';
                    await sendPushNotification({
                        token: partner.fcm_token,
                        title: isTravel
                            ? `✈️ ${senderName} lên kế hoạch chuyến đi mới!`
                            : `💌 ${senderName} rủ đi hẹn hò!`,
                        body: `"${title}" — Mở xem cùng nhau nhé 💕`,
                        data: { type: 'TRIP_CREATED', tripTitle: String(title || '') },
                    });
                }
            }
        } catch (fcmErr) {
            logger.error(`[Trip] FCM push error: ${fcmErr.message}`);
        }

        res.status(201).json(createdItem);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id
async function update(req, res, next) {
    try {
        const { id } = req.params;
        const room = req.coupleRoom;
        const roomId = room.id;
        const userId = req.dbUser.id;
        const body = req.body || {};

        const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title');
        const trimmedTitle = hasTitle ? String(body.title ?? '').trim().slice(0, 120) : null;
        if (hasTitle && !trimmedTitle) {
            return res.status(400).json({ error: 'Tên chuyến đi không được để trống' });
        }

        const hasLocation = Object.prototype.hasOwnProperty.call(body, 'location');
        const hasNote = Object.prototype.hasOwnProperty.call(body, 'note');
        const hasPlannedDate = Object.prototype.hasOwnProperty.call(body, 'planned_date');
        const hasEndDate = Object.prototype.hasOwnProperty.call(body, 'end_date');
        const hasPlannedTime = Object.prototype.hasOwnProperty.call(body, 'planned_time');
        const hasTripType = Object.prototype.hasOwnProperty.call(body, 'trip_type') &&
            (body.trip_type === 'date' || body.trip_type === 'travel');
        const hasTravelVibe = Object.prototype.hasOwnProperty.call(body, 'travel_vibe') &&
            VALID_VIBES.has(body.travel_vibe);
        const hasDurationDays = Object.prototype.hasOwnProperty.call(body, 'duration_days') &&
            body.duration_days !== null && body.duration_days !== '';
        const hasBudgetTarget = Object.prototype.hasOwnProperty.call(body, 'budget_target');
        const hasFundEnabled = Object.prototype.hasOwnProperty.call(body, 'fund_enabled') &&
            typeof body.fund_enabled === 'boolean';
        const hasFundHolder = Object.prototype.hasOwnProperty.call(body, 'fund_holder_user_id');
        const hasDateStops = Object.prototype.hasOwnProperty.call(body, 'date_stops');
        const hasMemoryNote = Object.prototype.hasOwnProperty.call(body, 'memory_note');
        const hasRating = Object.prototype.hasOwnProperty.call(body, 'rating');

        const plannedDateStr = hasPlannedDate ? extractDateOnly(body.planned_date) : null;
        const endDateStr = hasEndDate ? extractDateOnly(body.end_date) : null;
        if (hasPlannedDate && hasEndDate && isEndBeforeStart(plannedDateStr, endDateStr)) {
            return res.status(400).json({ error: 'Ngày về không được trước ngày khởi hành' });
        }

        const parsedBudget = hasBudgetTarget
            ? (body.budget_target === null || body.budget_target === ''
                ? null
                : Math.max(0, Math.round(Number(body.budget_target)) || 0))
            : null;
        const safeDuration = hasDurationDays
            ? Math.max(1, Math.min(30, parseInt(body.duration_days, 10) || 2))
            : null;
        const safeFundHolder = hasFundHolder
            ? (body.fund_holder_user_id &&
                (body.fund_holder_user_id === room.user_a_id || body.fund_holder_user_id === room.user_b_id)
                ? body.fund_holder_user_id
                : null)
            : null;
        const safeDateStops = hasDateStops ? sanitizeDateStops(body.date_stops) : undefined;

        const result = await query(
            `UPDATE trip_plans tp
             SET title               = CASE WHEN $3 THEN $4 ELSE tp.title END,
                 location            = CASE WHEN $5 THEN $6 ELSE tp.location END,
                 note                = CASE WHEN $7 THEN $8 ELSE tp.note END,
                 planned_date        = CASE WHEN $9 THEN $10::date ELSE tp.planned_date END,
                 end_date            = CASE WHEN $11 THEN $12::date ELSE tp.end_date END,
                 planned_time        = CASE WHEN $13 THEN $14 ELSE tp.planned_time END,
                 trip_type           = CASE WHEN $15 THEN $16 ELSE tp.trip_type END,
                 travel_vibe         = CASE WHEN $17 THEN $18 ELSE tp.travel_vibe END,
                 duration_days       = CASE WHEN $19 THEN $20::smallint ELSE tp.duration_days END,
                 budget_target       = CASE WHEN $21 THEN $22::bigint ELSE tp.budget_target END,
                 fund_enabled        = CASE WHEN $23 THEN $24::boolean ELSE tp.fund_enabled END,
                 fund_holder_user_id = CASE WHEN $25 THEN $26::uuid ELSE tp.fund_holder_user_id END,
                 date_stops          = CASE WHEN $27 THEN $28::jsonb ELSE tp.date_stops END,
                 memory_note         = CASE WHEN $29 THEN $30 ELSE tp.memory_note END,
                 rating              = CASE WHEN $31 THEN $32::smallint ELSE tp.rating END,
                 updated_at          = NOW()
             FROM users u
             WHERE tp.id = $1
               AND tp.couple_room_id = $2
               AND tp.is_deleted = FALSE
               AND u.id = tp.added_by
             RETURNING ${TRIP_PUBLIC_COLS}, u.display_name AS added_by_name`,
            [
                id,
                roomId,
                hasTitle, trimmedTitle,
                hasLocation, hasLocation ? String(body.location ?? '').trim().slice(0, 2000) : null,
                hasNote, hasNote ? (body.note || null) : null,
                hasPlannedDate, plannedDateStr,
                hasEndDate, endDateStr,
                hasPlannedTime, hasPlannedTime ? (body.planned_time || null) : null,
                hasTripType, hasTripType ? body.trip_type : null,
                hasTravelVibe, hasTravelVibe ? body.travel_vibe : null,
                hasDurationDays, safeDuration,
                hasBudgetTarget, parsedBudget,
                hasFundEnabled, hasFundEnabled ? body.fund_enabled : null,
                hasFundHolder, safeFundHolder,
                safeDateStops !== undefined, safeDateStops !== undefined ? JSON.stringify(safeDateStops) : null,
                hasMemoryNote, hasMemoryNote ? (body.memory_note || null) : null,
                hasRating, hasRating ? (body.rating ?? null) : null,
            ]
        );

        if (!result.rows.length) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('trip:sync', {
                action: 'update',
                item: result.rows[0],
            });
        }

        res.json(result.rows[0]);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/done  (Atomic completion + optional memory_note & rating + Love Coins)
async function markDone(req, res, next) {
    try {
        const { id } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const body = req.body || {};
        const done = body.is_done === false ? false : true;
        const hasMemory = Object.prototype.hasOwnProperty.call(body, 'memory_note');
        const hasRating = Object.prototype.hasOwnProperty.call(body, 'rating');

        const txResult = await transaction(async (client) => {
            const currentResult = await client.query(
                `SELECT id, is_done
                 FROM trip_plans
                 WHERE id = $1
                   AND couple_room_id = $2
                   AND is_deleted = FALSE
                 FOR UPDATE`,
                [id, roomId]
            );

            if (!currentResult.rows.length) {
                return { notFound: true };
            }

            const wasDone = currentResult.rows[0].is_done === true;
            const updatedResult = await client.query(
                `UPDATE trip_plans tp
                 SET is_done     = $3,
                     memory_note = CASE WHEN $4 THEN $5 ELSE tp.memory_note END,
                     rating      = CASE WHEN $6 THEN $7::smallint ELSE tp.rating END,
                     updated_at  = NOW()
                 FROM users u
                 WHERE tp.id = $1
                   AND tp.couple_room_id = $2
                   AND tp.is_deleted = FALSE
                   AND u.id = tp.added_by
                 RETURNING ${TRIP_PUBLIC_COLS}, u.display_name AS added_by_name`,
                [
                    id,
                    roomId,
                    done,
                    hasMemory, hasMemory ? (body.memory_note || null) : null,
                    hasRating, hasRating ? (body.rating ?? null) : null,
                ]
            );

            const item = updatedResult.rows[0];
            let rewardResult = null;
            if (!wasDone && done) {
                rewardResult = await awardLoveCoins({
                    client,
                    coupleRoomId: roomId,
                    rewardType: REWARD_PRESETS.tripDone.type,
                    rewardKey: id,
                    coins: REWARD_PRESETS.tripDone.coins,
                    awardedBy: userId,
                    metadata: {
                        source: 'trip.markDone',
                    },
                });
            }

            return { item, rewardResult };
        });

        if (txResult.notFound) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const tripItem = txResult.item;

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('trip:sync', {
                action: 'update',
                item: tripItem,
            });
        }

        res.json({
            ...tripItem,
            reward_coins: txResult.rewardResult?.awarded ? txResult.rewardResult.coins : 0,
        });
    } catch (err) {
        next(err);
    }
}

// DELETE /api/trips/:id (Atomic soft-delete of trip + child itinerary/expenses/bookings via CTE)
async function remove(req, res, next) {
    try {
        const { id } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;

        const result = await query(
            `WITH del_trip AS (
                UPDATE trip_plans
                SET is_deleted = TRUE, updated_at = NOW()
                WHERE id = $1
                  AND couple_room_id = $2
                  AND is_deleted = FALSE
                RETURNING id, title, is_deleted
             ),
             del_it AS (
                UPDATE trip_itinerary_items
                SET is_deleted = TRUE, updated_at = NOW()
                WHERE trip_id IN (SELECT id FROM del_trip) AND is_deleted = FALSE
             ),
             del_ex AS (
                UPDATE trip_expenses
                SET is_deleted = TRUE, updated_at = NOW()
                WHERE trip_id IN (SELECT id FROM del_trip) AND is_deleted = FALSE
             ),
             del_bk AS (
                UPDATE trip_bookings
                SET is_deleted = TRUE, updated_at = NOW()
                WHERE trip_id IN (SELECT id FROM del_trip) AND is_deleted = FALSE
             )
             SELECT * FROM del_trip`,
            [id, roomId]
        );

        if (!result.rows.length) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('trip:sync', {
                action: 'delete',
                item: result.rows[0],
            });
        }

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/packing
async function updatePackingList(req, res, next) {
    try {
        const { id } = req.params;
        const room = req.coupleRoom;
        const roomId = room.id;
        const userId = req.dbUser.id;
        const { packing_list, packing_items } = req.body;

        const indices = Array.isArray(packing_list)
            ? [...new Set(packing_list.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < 50))]
            : undefined;
        const customItems = Array.isArray(packing_items)
            ? packing_items.slice(0, 80).map((it) => {
                const rawAssigneeId = typeof it?.assignee_id === 'string' ? it.assignee_id.trim() : '';
                const safeAssigneeId =
                    rawAssigneeId === room.user_a_id || rawAssigneeId === room.user_b_id
                        ? rawAssigneeId
                        : 'shared';
                const resolvedOwner = typeof it?.owner === 'string' && it.owner.trim()
                    ? it.owner.trim().slice(0, 32)
                    : (typeof it?.assignee === 'string' && it.assignee.trim()
                        ? it.assignee.trim().slice(0, 32)
                        : 'Chung');
                return {
                    id: String(it?.id || uuidv4()).slice(0, 48),
                    label: String(it?.label || '').trim().slice(0, 80),
                    checked: Boolean(it?.checked),
                    assignee_id: safeAssigneeId,
                    owner: resolvedOwner,
                    assignee: resolvedOwner,
                };
            }).filter((it) => it.label.length > 0)
            : undefined;

        const updatedTrip = await transaction(async (client) => {
            const lock = await client.query(
                `SELECT id FROM trip_plans WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE FOR UPDATE`,
                [id, roomId]
            );
            if (!lock.rows.length) return null;

            const result = await client.query(
                `UPDATE trip_plans tp
                 SET packing_list  = COALESCE($3::jsonb, tp.packing_list),
                     packing_items = COALESCE($4::jsonb, tp.packing_items),
                     updated_at    = NOW()
                 FROM users u
                 WHERE tp.id = $1 AND tp.couple_room_id = $2 AND tp.is_deleted = FALSE AND u.id = tp.added_by
                 RETURNING ${TRIP_PUBLIC_COLS}, u.display_name AS added_by_name`,
                [
                    id,
                    roomId,
                    indices !== undefined ? JSON.stringify(indices) : null,
                    customItems !== undefined ? JSON.stringify(customItems) : null,
                ]
            );
            return result.rows[0] || null;
        });

        if (!updatedTrip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('trip:sync', {
                action: 'packing_update',
                tripId: id,
                item: updatedTrip,
                packing_list: updatedTrip.packing_list,
                packing_items: updatedTrip.packing_items,
            });
        }

        res.json({
            success: true,
            item: updatedTrip,
            packing_list: updatedTrip.packing_list,
            packing_items: updatedTrip.packing_items,
        });
    } catch (err) {
        next(err);
    }
}

// POST /api/trips/:id/heading-out
async function headingOut(req, res, next) {
    try {
        const { id } = req.params;
        const room = req.coupleRoom;
        const userId = req.dbUser.id;
        const senderName = req.dbUser.display_name || 'Người thương';
        const travelMode = (req.body?.travel_mode || 'Xe máy').toString().trim().slice(0, 40);
        const emoji = (req.body?.emoji || '🛵').toString().trim().slice(0, 16);
        const etaMinutes = req.body?.eta_minutes
            ? Math.max(1, Math.min(240, parseInt(req.body.eta_minutes, 10) || 0))
            : null;

        const tripRes = await query(
            `SELECT id, title, location
             FROM trip_plans
             WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE`,
            [id, room.id]
        );
        if (!tripRes.rows.length) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }
        const plan = tripRes.rows[0];
        const partnerId = room.user_a_id === userId ? room.user_b_id : room.user_a_id;

        const io = getIO();
        const partnerOnline = partnerId ? isUserOnline(partnerId) : false;
        if (io && partnerId) {
            io.to(`user:${partnerId}`).emit('trip:heading_out', {
                tripId: plan.id,
                senderName,
                placeTitle: plan.title,
                destination: plan.location || '',
                travelMode,
                emoji,
                etaMinutes,
            });
        }

        // Only send FCM when partner is offline to prevent double alert
        if (partnerId && !partnerOnline) {
            try {
                const partnerRow = await query(
                    'SELECT fcm_token FROM users WHERE id = $1',
                    [partnerId]
                );
                const fcmToken = partnerRow.rows[0]?.fcm_token;
                if (fcmToken) {
                    const etaSuffix = etaMinutes ? ` (tầm ${etaMinutes} phút nữa tới)` : '';
                    await sendPushNotification({
                        token: fcmToken,
                        title: `${emoji} ${senderName} đang xuất phát!`,
                        body: `Đang đi ${travelMode} tới "${plan.title}"${etaSuffix} 💕`,
                        data: {
                            type: 'TRIP_HEADING_OUT',
                            tripId: plan.id,
                            placeTitle: plan.title,
                            travelMode,
                            emoji,
                            ...(etaMinutes ? { etaMinutes: String(etaMinutes) } : {}),
                        },
                    });
                }
            } catch (pushErr) {
                logger.warn({ err: pushErr }, '[Trip] headingOut FCM push skipped');
            }
        }

        res.json({
            success: true,
            delivered: true,
            online: partnerOnline,
        });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    list,
    create,
    update,
    markDone,
    remove,
    updatePackingList,
    headingOut,
};
