const { query, transaction } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { getIO, isUserOnline } = require('../socket/socket.handler');
const { sendPushNotification } = require('../config/firebase');
const { getPartner } = require('../services/partner.service');
const logger = require('../config/logger');

const VALID_VIBES = new Set(['beach', 'mountain', 'city', 'staycation']);
const VALID_ITINERARY_CATEGORIES = new Set([
    'food', 'cafe', 'sightseeing', 'hotel', 'transport', 'photo', 'other',
]);
const VALID_ITINERARY_STATUSES = new Set(['planned', 'checked_in', 'skipped']);
const VALID_EXPENSE_CATEGORIES = new Set([
    'hotel', 'food', 'transport', 'activity', 'shopping', 'other',
]);
const VALID_SPLIT_MODES = new Set(['shared_fund', 'equal', 'treat', 'settlement']);
const VALID_REACTIONS = new Set(['❤️', '🥹', '🫶', '🙏', '✨']);

function sanitizeItineraryForViewer(item, viewerUserId) {
    if (!item) return item;
    const isHiddenSecret =
        item.is_secret === true &&
        item.secret_revealed !== true &&
        item.added_by !== viewerUserId;
    if (!isHiddenSecret) return item;
    return {
        ...item,
        title: 'Bí mật của người thương 🎁',
        location_name: '',
        note: null,
        estimated_cost: null,
    };
}

function maskItineraryForPartnerBroadcast(item) {
    if (!item) return item;
    if (item.is_secret === true && item.secret_revealed !== true) {
        return {
            ...item,
            title: 'Bí mật của người thương 🎁',
            location_name: '',
            note: null,
            estimated_cost: null,
        };
    }
    return item;
}

function emitStudioSync(roomId, userId, payload) {
    const io = getIO();
    if (!io) return;
    io.to(`room:${roomId}`).except(`user:${userId}`).emit('trip:studio_sync', payload);
}

async function ensureTripBelongsToRoom(tripId, roomId) {
    const res = await query(
        `SELECT tp.*, u.display_name AS added_by_name
         FROM trip_plans tp
         JOIN users u ON tp.added_by = u.id
         WHERE tp.id = $1 AND tp.couple_room_id = $2 AND tp.is_deleted = FALSE`,
        [tripId, roomId]
    );
    return res.rows[0] || null;
}

function parseNonNegBigInt(val, max = 500_000_000_000) {
    if (val === null || val === undefined || val === '') return null;
    const num = Math.round(Number(val));
    if (!Number.isFinite(num) || num < 0) return 0;
    return Math.min(num, max);
}

// GET /api/trips/:id/studio
async function getStudio(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const room = req.coupleRoom;
        const userId = req.dbUser.id;

        const trip = await ensureTripBelongsToRoom(tripId, room.id);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const [membersRes, itineraryRes, expensesRes] = await Promise.all([
            query(
                `SELECT id, display_name, avatar_url
                 FROM users
                 WHERE id = ANY($1::uuid[])`,
                [[room.user_a_id, room.user_b_id].filter(Boolean)]
            ),
            query(
                `SELECT ti.*, u.display_name AS added_by_name
                 FROM trip_itinerary_items ti
                 JOIN users u ON ti.added_by = u.id
                 WHERE ti.trip_id = $1 AND ti.couple_room_id = $2 AND ti.is_deleted = FALSE
                 ORDER BY ti.day_index ASC, ti.sort_order ASC, ti.created_at ASC`,
                [tripId, room.id]
            ),
            query(
                `SELECT te.*,
                        u.display_name AS added_by_name,
                        p.display_name AS paid_by_name
                 FROM trip_expenses te
                 JOIN users u ON te.added_by = u.id
                 LEFT JOIN users p ON te.paid_by_user_id = p.id
                 WHERE te.trip_id = $1 AND te.couple_room_id = $2 AND te.is_deleted = FALSE
                 ORDER BY COALESCE(te.expense_date, te.created_at::date) DESC, te.created_at DESC`,
                [tripId, room.id]
            ),
        ]);

        const membersMap = new Map(membersRes.rows.map((m) => [m.id, m]));
        const userA = membersMap.get(room.user_a_id) || null;
        const userB = membersMap.get(room.user_b_id) || null;

        const itineraryItems = itineraryRes.rows.map((item) =>
            sanitizeItineraryForViewer(item, userId)
        );

        res.json({
            trip,
            room_members: {
                user_a_id: room.user_a_id,
                user_b_id: room.user_b_id,
                user_a_name: userA?.display_name || 'Người A',
                user_b_name: userB?.display_name || 'Người B',
                user_a_avatar: userA?.avatar_url || null,
                user_b_avatar: userB?.avatar_url || null,
            },
            itinerary_items: itineraryItems,
            expenses: expensesRes.rows,
        });
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/budget
async function updateBudget(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const body = req.body || {};

        const hasEndDate = Object.prototype.hasOwnProperty.call(body, 'end_date');
        const hasVibe = Object.prototype.hasOwnProperty.call(body, 'travel_vibe');
        const hasBudget = Object.prototype.hasOwnProperty.call(body, 'budget_target');
        const hasFundEnabled = Object.prototype.hasOwnProperty.call(body, 'fund_enabled');
        const hasFundA = Object.prototype.hasOwnProperty.call(body, 'shared_fund_a');
        const hasFundB = Object.prototype.hasOwnProperty.call(body, 'shared_fund_b');

        const vibe = VALID_VIBES.has(body.travel_vibe) ? body.travel_vibe : 'city';
        const budgetVal = hasBudget
            ? (body.budget_target === null || body.budget_target === '' ? null : parseNonNegBigInt(body.budget_target))
            : null;
        const fundAVal = hasFundA ? (parseNonNegBigInt(body.shared_fund_a) ?? 0) : null;
        const fundBVal = hasFundB ? (parseNonNegBigInt(body.shared_fund_b) ?? 0) : null;

        const result = await query(
            `UPDATE trip_plans tp
             SET end_date      = CASE WHEN $3 THEN $4::date ELSE tp.end_date END,
                 travel_vibe   = CASE WHEN $5 THEN $6 ELSE tp.travel_vibe END,
                 budget_target = CASE WHEN $7 THEN $8::bigint ELSE tp.budget_target END,
                 fund_enabled  = CASE WHEN $9 THEN $10::boolean ELSE tp.fund_enabled END,
                 shared_fund_a = CASE WHEN $11 THEN $12::bigint ELSE tp.shared_fund_a END,
                 shared_fund_b = CASE WHEN $13 THEN $14::bigint ELSE tp.shared_fund_b END,
                 updated_at    = NOW()
             FROM users u
             WHERE tp.id = $1 AND tp.couple_room_id = $2 AND tp.is_deleted = FALSE AND u.id = tp.added_by
             RETURNING tp.*, u.display_name AS added_by_name`,
            [
                tripId,
                roomId,
                hasEndDate, hasEndDate ? (body.end_date || null) : null,
                hasVibe, hasVibe ? vibe : null,
                hasBudget, budgetVal,
                hasFundEnabled, hasFundEnabled ? Boolean(body.fund_enabled) : null,
                hasFundA, fundAVal,
                hasFundB, fundBVal,
            ]
        );

        if (!result.rows.length) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const updatedTrip = result.rows[0];
        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'budget',
            action: 'update',
            trip: updatedTrip,
        });

        res.json(updatedTrip);
    } catch (err) {
        next(err);
    }
}

// POST /api/trips/:id/itinerary
async function createItineraryItem(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const senderName = req.dbUser.display_name || 'Người thương';

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const body = req.body || {};
        const dayIndex = Math.max(0, Math.min(30, parseInt(body.day_index ?? 1, 10) || 0));
        const category = VALID_ITINERARY_CATEGORIES.has(body.category)
            ? body.category
            : 'sightseeing';
        const isSecret = Boolean(body.is_secret);
        const estimatedCost = parseNonNegBigInt(body.estimated_cost);

        const maxOrderRes = await query(
            `SELECT COALESCE(MAX(sort_order), -1)::int AS max_order
             FROM trip_itinerary_items
             WHERE trip_id = $1 AND day_index = $2 AND is_deleted = FALSE`,
            [tripId, dayIndex]
        );
        const nextOrder = (maxOrderRes.rows[0]?.max_order ?? -1) + 1;

        const insertRes = await query(
            `INSERT INTO trip_itinerary_items (
                id, trip_id, couple_room_id, added_by, day_index, sort_order,
                start_time, category, title, location_name, note,
                estimated_cost, status, is_secret, secret_hint, secret_revealed
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'planned', $13, $14, FALSE)
             RETURNING *`,
            [
                uuidv4(),
                tripId,
                roomId,
                userId,
                dayIndex,
                nextOrder,
                body.start_time ? String(body.start_time).trim().slice(0, 8) : null,
                category,
                String(body.title || '').trim().slice(0, 160),
                typeof body.location_name === 'string' ? body.location_name.trim().slice(0, 255) : '',
                body.note ? String(body.note).trim().slice(0, 1000) : null,
                estimatedCost,
                isSecret,
                isSecret && body.secret_hint ? String(body.secret_hint).trim().slice(0, 160) : null,
            ]
        );

        const item = { ...insertRes.rows[0], added_by_name: senderName };
        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'itinerary',
            action: 'create',
            item: maskItineraryForPartnerBroadcast(item),
        });

        res.status(201).json(item);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/itinerary/:itemId
async function updateItineraryItem(req, res, next) {
    try {
        const { id: tripId, itemId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const body = req.body || {};

        const existingRes = await query(
            `SELECT * FROM trip_itinerary_items
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
            [itemId, tripId, roomId]
        );
        if (!existingRes.rows.length) {
            return res.status(404).json({ error: 'Itinerary item not found' });
        }
        const existing = existingRes.rows[0];
        if (existing.is_secret && !existing.secret_revealed && existing.added_by !== userId) {
            // Partner cannot overwrite hidden secret details; only status check-in allowed if needed
            const allowedOnlyStatus = Object.keys(body).every((k) => k === 'status');
            if (!allowedOnlyStatus) {
                return res.status(403).json({ error: 'Khung giờ bí mật chỉ người tạo mới chỉnh sửa được' });
            }
        }

        const hasDay = Object.prototype.hasOwnProperty.call(body, 'day_index');
        const hasSort = Object.prototype.hasOwnProperty.call(body, 'sort_order');
        const hasTime = Object.prototype.hasOwnProperty.call(body, 'start_time');
        const hasCat = Object.prototype.hasOwnProperty.call(body, 'category');
        const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title');
        const hasLoc = Object.prototype.hasOwnProperty.call(body, 'location_name');
        const hasNote = Object.prototype.hasOwnProperty.call(body, 'note');
        const hasCost = Object.prototype.hasOwnProperty.call(body, 'estimated_cost');
        const hasStatus = Object.prototype.hasOwnProperty.call(body, 'status');
        const hasSecret = Object.prototype.hasOwnProperty.call(body, 'is_secret');
        const hasHint = Object.prototype.hasOwnProperty.call(body, 'secret_hint');

        const nextDay = hasDay ? Math.max(0, Math.min(30, parseInt(body.day_index, 10) || 0)) : null;
        const nextSort = hasSort ? Math.max(0, parseInt(body.sort_order, 10) || 0) : null;
        const nextCat = hasCat && VALID_ITINERARY_CATEGORIES.has(body.category) ? body.category : existing.category;
        const nextStatus = hasStatus && VALID_ITINERARY_STATUSES.has(body.status) ? body.status : existing.status;
        const nextCost = hasCost
            ? (body.estimated_cost === null || body.estimated_cost === '' ? null : parseNonNegBigInt(body.estimated_cost))
            : null;

        const updateRes = await query(
            `UPDATE trip_itinerary_items ti
             SET day_index      = CASE WHEN $4 THEN $5::smallint ELSE ti.day_index END,
                 sort_order     = CASE WHEN $6 THEN $7::int ELSE ti.sort_order END,
                 start_time     = CASE WHEN $8 THEN $9 ELSE ti.start_time END,
                 category       = CASE WHEN $10 THEN $11 ELSE ti.category END,
                 title          = CASE WHEN $12 THEN $13 ELSE ti.title END,
                 location_name  = CASE WHEN $14 THEN $15 ELSE ti.location_name END,
                 note           = CASE WHEN $16 THEN $17 ELSE ti.note END,
                 estimated_cost = CASE WHEN $18 THEN $19::bigint ELSE ti.estimated_cost END,
                 status         = CASE WHEN $20 THEN $21 ELSE ti.status END,
                 is_secret      = CASE WHEN $22 THEN $23::boolean ELSE ti.is_secret END,
                 secret_hint    = CASE WHEN $24 THEN $25 ELSE ti.secret_hint END,
                 updated_at     = NOW()
             FROM users u
             WHERE ti.id = $1 AND ti.trip_id = $2 AND ti.couple_room_id = $3 AND ti.is_deleted = FALSE
               AND u.id = ti.added_by
             RETURNING ti.*, u.display_name AS added_by_name`,
            [
                itemId, tripId, roomId,
                hasDay, nextDay,
                hasSort, nextSort,
                hasTime, hasTime ? (body.start_time ? String(body.start_time).trim().slice(0, 8) : null) : null,
                hasCat, nextCat,
                hasTitle, hasTitle ? String(body.title || '').trim().slice(0, 160) : null,
                hasLoc, hasLoc ? String(body.location_name ?? '').trim().slice(0, 255) : null,
                hasNote, hasNote ? (body.note ? String(body.note).trim().slice(0, 1000) : null) : null,
                hasCost, nextCost,
                hasStatus, nextStatus,
                hasSecret, hasSecret ? Boolean(body.is_secret) : null,
                hasHint, hasHint ? (body.secret_hint ? String(body.secret_hint).trim().slice(0, 160) : null) : null,
            ]
        );

        const updated = updateRes.rows[0];
        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'itinerary',
            action: 'update',
            item: maskItineraryForPartnerBroadcast(updated),
        });

        res.json(sanitizeItineraryForViewer(updated, userId));
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/itinerary/:itemId/reveal
async function revealItineraryItem(req, res, next) {
    try {
        const { id: tripId, itemId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const senderName = req.dbUser.display_name || 'Người thương';

        const existingRes = await query(
            `SELECT * FROM trip_itinerary_items
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
            [itemId, tripId, roomId]
        );
        if (!existingRes.rows.length) {
            return res.status(404).json({ error: 'Itinerary item not found' });
        }
        if (existingRes.rows[0].added_by !== userId) {
            return res.status(403).json({ error: 'Chỉ người tạo bí mật mới có thể hé lộ!' });
        }

        const updateRes = await query(
            `UPDATE trip_itinerary_items ti
             SET secret_revealed = TRUE, updated_at = NOW()
             FROM users u
             WHERE ti.id = $1 AND ti.trip_id = $2 AND ti.couple_room_id = $3 AND u.id = ti.added_by
             RETURNING ti.*, u.display_name AS added_by_name`,
            [itemId, tripId, roomId]
        );
        const revealed = updateRes.rows[0];

        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'itinerary',
            action: 'reveal',
            item: revealed,
        });

        // Push notify partner about revealed surprise
        try {
            const partner = await getPartner(userId, roomId);
            if (partner && !isUserOnline(partner.id) && partner.fcm_token) {
                await sendPushNotification({
                    token: partner.fcm_token,
                    title: `🎁 ${senderName} vừa hé lộ bí mật!`,
                    body: `Mở lịch trình xem ngay: "${revealed.title}" ✨`,
                    data: { type: 'TRIP_SECRET_REVEALED', tripId },
                });
            }
        } catch (pushErr) {
            logger.warn(`[TripStudio] reveal FCM error: ${pushErr.message}`);
        }

        res.json(revealed);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/itinerary/reorder
async function reorderItineraryItems(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const items = Array.isArray(req.body?.items) ? req.body.items : [];

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        await transaction(async (client) => {
            for (const entry of items.slice(0, 100)) {
                if (!entry?.id) continue;
                const dayIdx = Math.max(0, Math.min(30, parseInt(entry.day_index ?? 1, 10) || 0));
                const order = Math.max(0, parseInt(entry.sort_order ?? 0, 10) || 0);
                await client.query(
                    `UPDATE trip_itinerary_items
                     SET day_index = $4, sort_order = $5, updated_at = NOW()
                     WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
                    [entry.id, tripId, roomId, dayIdx, order]
                );
            }
        });

        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'itinerary',
            action: 'reorder',
            items,
        });

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// DELETE /api/trips/:id/itinerary/:itemId
async function deleteItineraryItem(req, res, next) {
    try {
        const { id: tripId, itemId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;

        const resDel = await query(
            `UPDATE trip_itinerary_items
             SET is_deleted = TRUE, updated_at = NOW()
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE
             RETURNING id`,
            [itemId, tripId, roomId]
        );
        if (!resDel.rows.length) {
            return res.status(404).json({ error: 'Itinerary item not found' });
        }

        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'itinerary',
            action: 'delete',
            itemId,
        });

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// POST /api/trips/:id/expenses
async function createExpense(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const room = req.coupleRoom;
        const userId = req.dbUser.id;
        const body = req.body || {};

        const trip = await ensureTripBelongsToRoom(tripId, room.id);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const amount = parseNonNegBigInt(body.amount);
        if (!amount || amount <= 0) {
            return res.status(400).json({ error: 'Số tiền phải lớn hơn 0' });
        }

        const splitMode = VALID_SPLIT_MODES.has(body.split_mode) ? body.split_mode : 'equal';
        const category = VALID_EXPENSE_CATEGORIES.has(body.category) ? body.category : 'food';

        let paidBy = null;
        if (splitMode !== 'shared_fund') {
            const candidate = body.paid_by_user_id || userId;
            if (candidate !== room.user_a_id && candidate !== room.user_b_id) {
                paidBy = userId;
            } else {
                paidBy = candidate;
            }
        }

        const dayIndex = body.day_index !== undefined && body.day_index !== null && body.day_index !== ''
            ? Math.max(0, Math.min(30, parseInt(body.day_index, 10) || 0))
            : null;

        const insertRes = await query(
            `WITH inserted AS (
                INSERT INTO trip_expenses (
                    id, trip_id, couple_room_id, added_by, paid_by_user_id,
                    itinerary_item_id, title, category, amount, split_mode,
                    expense_date, day_index, note
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date, $12, $13)
                RETURNING *
             )
             SELECT i.*,
                    u.display_name AS added_by_name,
                    p.display_name AS paid_by_name
             FROM inserted i
             JOIN users u ON i.added_by = u.id
             LEFT JOIN users p ON i.paid_by_user_id = p.id`,
            [
                uuidv4(),
                tripId,
                room.id,
                userId,
                paidBy,
                body.itinerary_item_id || null,
                String(body.title || '').trim().slice(0, 160),
                category,
                amount,
                splitMode,
                body.expense_date || null,
                dayIndex,
                body.note ? String(body.note).trim().slice(0, 600) : null,
            ]
        );

        const expense = insertRes.rows[0];
        emitStudioSync(room.id, userId, {
            tripId,
            scope: 'expense',
            action: 'create',
            expense,
        });

        res.status(201).json(expense);
    } catch (err) {
        next(err);
    }
}

// DELETE /api/trips/:id/expenses/:expenseId
async function deleteExpense(req, res, next) {
    try {
        const { id: tripId, expenseId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;

        const delRes = await query(
            `UPDATE trip_expenses
             SET is_deleted = TRUE, updated_at = NOW()
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE
             RETURNING id`,
            [expenseId, tripId, roomId]
        );
        if (!delRes.rows.length) {
            return res.status(404).json({ error: 'Expense not found' });
        }

        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'expense',
            action: 'delete',
            expenseId,
        });

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// POST /api/trips/:id/expenses/:expenseId/react
async function reactExpense(req, res, next) {
    try {
        const { id: tripId, expenseId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const userName = req.dbUser.display_name || 'Người thương';
        const emoji = String(req.body?.emoji || '❤️').trim();

        if (!VALID_REACTIONS.has(emoji)) {
            return res.status(400).json({ error: 'Biểu cảm không hợp lệ' });
        }

        const currentRes = await query(
            `SELECT id, reactions
             FROM trip_expenses
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
            [expenseId, tripId, roomId]
        );
        if (!currentRes.rows.length) {
            return res.status(404).json({ error: 'Expense not found' });
        }

        const existingList = Array.isArray(currentRes.rows[0].reactions)
            ? currentRes.rows[0].reactions
            : [];
        const prevMine = existingList.find((r) => r?.user_id === userId);
        let nextList = existingList.filter((r) => r?.user_id !== userId);
        if (!prevMine || prevMine.emoji !== emoji) {
            nextList.push({
                user_id: userId,
                user_name: userName,
                emoji,
                created_at: new Date().toISOString(),
            });
        }

        const updateRes = await query(
            `WITH updated AS (
                UPDATE trip_expenses
                SET reactions = $4::jsonb, updated_at = NOW()
                WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE
                RETURNING *
             )
             SELECT up.*,
                    u.display_name AS added_by_name,
                    p.display_name AS paid_by_name
             FROM updated up
             JOIN users u ON up.added_by = u.id
             LEFT JOIN users p ON up.paid_by_user_id = p.id`,
            [expenseId, tripId, roomId, JSON.stringify(nextList)]
        );

        const updatedExpense = updateRes.rows[0];
        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'expense',
            action: 'update',
            expense: updatedExpense,
        });

        res.json(updatedExpense);
    } catch (err) {
        next(err);
    }
}

module.exports = {
    getStudio,
    updateBudget,
    createItineraryItem,
    updateItineraryItem,
    revealItineraryItem,
    reorderItineraryItems,
    deleteItineraryItem,
    createExpense,
    deleteExpense,
    reactExpense,
    sanitizeItineraryForViewer,
};
