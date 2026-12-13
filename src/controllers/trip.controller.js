const { query, transaction } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { getIO, isUserOnline } = require('../socket/socket.handler');
const { sendPushNotification } = require('../config/firebase');
const logger = require('../config/logger');
const { awardLoveCoins, REWARD_PRESETS } = require('../services/loveCoinReward.service');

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
            `SELECT tp.*,
                    u.display_name AS added_by_name,
                    COALESCE((
                        SELECT COUNT(*)::int
                        FROM trip_itinerary_items ti
                        WHERE ti.trip_id = tp.id AND ti.is_deleted = FALSE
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
        const roomId = req.coupleRoom.id;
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
            budget_target,
            fund_enabled,
        } = req.body;
        const senderName = req.dbUser.display_name || 'Người ấy';
        const validVibes = new Set(['beach', 'mountain', 'city', 'staycation']);
        const safeVibe = validVibes.has(travel_vibe) ? travel_vibe : 'city';
        const parsedBudget =
            budget_target !== undefined && budget_target !== null && budget_target !== ''
                ? Math.max(0, Math.round(Number(budget_target)) || 0)
                : null;

        const result = await query(
            `INSERT INTO trip_plans (
                id, couple_room_id, added_by, title, location, note,
                planned_date, end_date, planned_time, trip_type,
                travel_vibe, budget_target, fund_enabled
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             RETURNING *`,
            [
                uuidv4(),
                roomId,
                userId,
                title,
                typeof location === 'string' ? location.trim() : '',
                note || null,
                planned_date || null,
                end_date || null,
                planned_time || null,
                trip_type === 'travel' ? 'travel' : 'date',
                safeVibe,
                parsedBudget,
                Boolean(fund_enabled),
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
                    const senderName = req.dbUser.display_name || 'Người ấy';
                    await sendPushNotification({
                        token: partner.fcm_token,
                        title: `🗺️ ${senderName} lên kèo đi chơi!`,
                        body: `"${title}" — Vào xem lịch trình nhé 💕`,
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
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const body = req.body || {};
        const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title');
        const hasLocation = Object.prototype.hasOwnProperty.call(body, 'location');
        const hasNote = Object.prototype.hasOwnProperty.call(body, 'note');
        const hasPlannedDate = Object.prototype.hasOwnProperty.call(body, 'planned_date');
        const hasEndDate = Object.prototype.hasOwnProperty.call(body, 'end_date');
        const hasPlannedTime = Object.prototype.hasOwnProperty.call(body, 'planned_time');
        const hasTripType = Object.prototype.hasOwnProperty.call(body, 'trip_type');
        const hasTravelVibe = Object.prototype.hasOwnProperty.call(body, 'travel_vibe');
        const hasBudgetTarget = Object.prototype.hasOwnProperty.call(body, 'budget_target');
        const hasFundEnabled = Object.prototype.hasOwnProperty.call(body, 'fund_enabled');
        const hasMemoryNote = Object.prototype.hasOwnProperty.call(body, 'memory_note');
        const hasRating = Object.prototype.hasOwnProperty.call(body, 'rating');
        const hasIsDone = Object.prototype.hasOwnProperty.call(body, 'is_done');
        const validVibes = new Set(['beach', 'mountain', 'city', 'staycation']);
        const safeVibe = validVibes.has(body.travel_vibe) ? body.travel_vibe : 'city';
        const parsedBudget = hasBudgetTarget
            ? (body.budget_target === null || body.budget_target === ''
                ? null
                : Math.max(0, Math.round(Number(body.budget_target)) || 0))
            : null;

        const result = await query(
            `UPDATE trip_plans tp
             SET title         = CASE WHEN $3 THEN $4 ELSE tp.title END,
                 location      = CASE WHEN $5 THEN $6 ELSE tp.location END,
                 note          = CASE WHEN $7 THEN $8 ELSE tp.note END,
                 planned_date  = CASE WHEN $9 THEN $10::date ELSE tp.planned_date END,
                 end_date      = CASE WHEN $11 THEN $12::date ELSE tp.end_date END,
                 planned_time  = CASE WHEN $13 THEN $14 ELSE tp.planned_time END,
                 trip_type     = CASE WHEN $15 THEN $16 ELSE tp.trip_type END,
                 travel_vibe   = CASE WHEN $17 THEN $18 ELSE tp.travel_vibe END,
                 budget_target = CASE WHEN $19 THEN $20::bigint ELSE tp.budget_target END,
                 fund_enabled  = CASE WHEN $21 THEN $22::boolean ELSE tp.fund_enabled END,
                 memory_note   = CASE WHEN $23 THEN $24 ELSE tp.memory_note END,
                 rating        = CASE WHEN $25 THEN $26::smallint ELSE tp.rating END,
                 is_done       = CASE WHEN $27 THEN $28::boolean ELSE tp.is_done END,
                 updated_at    = NOW()
             FROM users u
             WHERE tp.id = $1
               AND tp.couple_room_id = $2
               AND tp.is_deleted = FALSE
               AND u.id = tp.added_by
             RETURNING tp.*, u.display_name AS added_by_name`,
            [
                id,
                roomId,
                hasTitle, hasTitle ? body.title : null,
                hasLocation, hasLocation ? (body.location ?? '') : null,
                hasNote, hasNote ? (body.note || null) : null,
                hasPlannedDate, hasPlannedDate ? (body.planned_date || null) : null,
                hasEndDate, hasEndDate ? (body.end_date || null) : null,
                hasPlannedTime, hasPlannedTime ? (body.planned_time || null) : null,
                hasTripType, hasTripType ? (body.trip_type === 'travel' ? 'travel' : 'date') : null,
                hasTravelVibe, hasTravelVibe ? safeVibe : null,
                hasBudgetTarget, parsedBudget,
                hasFundEnabled, hasFundEnabled ? Boolean(body.fund_enabled) : null,
                hasMemoryNote, hasMemoryNote ? (body.memory_note || null) : null,
                hasRating, hasRating ? (body.rating ?? null) : null,
                hasIsDone, hasIsDone ? Boolean(body.is_done) : null,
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

// PATCH /api/trips/:id/done
async function markDone(req, res, next) {
    try {
        const { id } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const done = req.body?.is_done === false ? false : true;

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
                 SET is_done = $3, updated_at = NOW()
                 FROM users u
                 WHERE tp.id = $1
                   AND tp.couple_room_id = $2
                   AND tp.is_deleted = FALSE
                   AND u.id = tp.added_by
                 RETURNING tp.*, u.display_name AS added_by_name`,
                [id, roomId, done]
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

// DELETE /api/trips/:id
async function remove(req, res, next) {
    try {
        const { id } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;

        const result = await query(
            `UPDATE trip_plans
             SET is_deleted = TRUE
             WHERE id = $1
               AND couple_room_id = $2
               AND is_deleted = FALSE
             RETURNING *`,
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
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const { packing_list, packing_items } = req.body;

        const indices = Array.isArray(packing_list)
            ? [...new Set(packing_list.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < 50))]
            : undefined;
        const customItems = Array.isArray(packing_items)
            ? packing_items.slice(0, 40).map((it) => {
                const resolvedOwner = typeof it?.owner === 'string' && it.owner.trim()
                    ? it.owner.trim().slice(0, 32)
                    : (typeof it?.assignee === 'string' && it.assignee.trim()
                        ? it.assignee.trim().slice(0, 32)
                        : 'Chung');
                return {
                    id: String(it?.id || uuidv4()).slice(0, 48),
                    label: String(it?.label || '').trim().slice(0, 80),
                    checked: Boolean(it?.checked),
                    owner: resolvedOwner,
                    assignee: resolvedOwner,
                };
            }).filter((it) => it.label.length > 0)
            : undefined;

        const result = await query(
            `UPDATE trip_plans tp
             SET packing_list  = COALESCE($3::jsonb, tp.packing_list),
                 packing_items = COALESCE($4::jsonb, tp.packing_items),
                 updated_at    = NOW()
             FROM users u
             WHERE tp.id = $1 AND tp.couple_room_id = $2 AND tp.is_deleted = FALSE AND u.id = tp.added_by
             RETURNING tp.*, u.display_name AS added_by_name`,
            [
                id,
                roomId,
                indices !== undefined ? JSON.stringify(indices) : null,
                customItems !== undefined ? JSON.stringify(customItems) : null,
            ]
        );

        if (!result.rows.length) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const updatedTrip = result.rows[0];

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
        let deliveredSocket = false;
        if (io && partnerId) {
            io.to(`user:${partnerId}`).emit('trip:heading_out', {
                tripId: plan.id,
                senderName,
                placeTitle: plan.title,
                destination: plan.location || '',
                travelMode,
                emoji,
            });
            deliveredSocket = isUserOnline(partnerId);
        }

        if (partnerId) {
            try {
                const partnerRow = await query(
                    'SELECT fcm_token FROM users WHERE id = $1',
                    [partnerId]
                );
                const fcmToken = partnerRow.rows[0]?.fcm_token;
                if (fcmToken) {
                    await sendPushNotification({
                        token: fcmToken,
                        title: `${emoji} ${senderName} đang xuất phát!`,
                        body: `Đang đi ${travelMode} tới "${plan.title}" — chuẩn bị sẵn sàng nhé!`,
                        data: {
                            type: 'trip_heading_out',
                            tripId: plan.id,
                            placeTitle: plan.title,
                            travelMode,
                            emoji,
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
            online: deliveredSocket,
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

