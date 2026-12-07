const { query, transaction } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { randomInt } = require('crypto');
const { getIO, isUserOnline } = require('../socket/socket.handler');
const { sendPushNotification } = require('../config/firebase');
const logger = require('../config/logger');

// GET /api/food?page=1&limit=50&category=...&favorite=...
async function list(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
        const offset = (page - 1) * limit;
        const { category, favorite } = req.query;

        let whereClause = 'WHERE fi.couple_room_id = $1 AND fi.is_deleted = FALSE';
        const params = [roomId];

        if (category && category !== 'Tất cả') {
            params.push(category);
            whereClause += ` AND fi.category = $${params.length}`;
        }

        if (favorite === 'true') {
            whereClause += ' AND fi.is_favorite = TRUE';
        }

        const countResult = await query(
            `SELECT COUNT(*)::int AS total FROM food_items fi ${whereClause}`,
            params
        );
        const total = countResult.rows[0]?.total || 0;

        const listParams = [...params, limit, offset];
        const result = await query(
            `SELECT fi.*, u.display_name AS added_by_name
             FROM food_items fi
             JOIN users u ON fi.added_by = u.id
             ${whereClause}
             ORDER BY fi.is_favorite DESC, fi.created_at DESC
             LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
            listParams
        );

        res.json({
            items: result.rows,
            is_premium: true,
            count: result.rows.length,
            total,
            page,
            limit,
            total_pages: Math.ceil(total / limit) || 1,
            free_limit: null,
        });
    } catch (err) {
        next(err);
    }
}

// POST /api/food
async function create(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const { name, emoji, location, category, notes, is_favorite, budget_tier, craving_tags } = req.body;

        const result = await query(
            `INSERT INTO food_items (id, couple_room_id, added_by, name, emoji, location, category, notes, is_favorite, eat_count, budget_tier, craving_tags)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
             RETURNING *`,
            [
                uuidv4(),
                roomId,
                userId,
                name.trim(),
                emoji || '🍜',
                location?.trim() || null,
                category?.trim() || 'Món chính',
                notes?.trim() || null,
                Boolean(is_favorite),
                0,
                budget_tier || null,
                JSON.stringify(Array.isArray(craving_tags) ? craving_tags.slice(0, 8) : []),
            ]
        );

        const item = result.rows[0];
        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('food:sync', {
                action: 'create',
                item,
            });
        }

        res.status(201).json(item);
    } catch (err) {
        next(err);
    }
}

// POST /api/food/pack - Batch import mood food pack with deduplication
async function importPack(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const { items } = req.body;

        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'Danh sách món ăn không hợp lệ' });
        }

        const createdItems = [];
        await transaction(async (client) => {
            const rawNames = items.map(i => (i.name?.trim() || 'Món ngon')).filter(Boolean);
            if (!rawNames.length) return;

            // 1 single query to check existing names in the room
            const existingRes = await client.query(
                `SELECT LOWER(TRIM(name)) as name_lower FROM food_items
                 WHERE couple_room_id = $1 AND is_deleted = FALSE AND LOWER(TRIM(name)) = ANY($2::text[])`,
                [roomId, rawNames.map(n => n.toLowerCase())]
            );
            const existingSet = new Set(existingRes.rows.map(r => r.name_lower));

            const seenInBatch = new Set();
            const toInsert = [];
            for (const item of items) {
                const itemName = item.name?.trim() || 'Món ngon';
                const lower = itemName.toLowerCase();
                if (existingSet.has(lower) || seenInBatch.has(lower)) {
                    continue;
                }
                seenInBatch.add(lower);
                toInsert.push({
                    name: itemName,
                    emoji: item.emoji || '🍜',
                    location: item.location?.trim() || null,
                    category: item.category?.trim() || 'Món chính',
                    notes: item.notes?.trim() || null,
                    is_favorite: Boolean(item.is_favorite),
                });
            }

            if (!toInsert.length) return;

            // Batch insert all new items in 1 query
            const valueRows = [];
            const params = [];
            toInsert.forEach((item, idx) => {
                const offset = idx * 9;
                valueRows.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, 0)`);
                params.push(
                    uuidv4(),
                    roomId,
                    userId,
                    item.name,
                    item.emoji,
                    item.location,
                    item.category,
                    item.notes,
                    item.is_favorite
                );
            });

            const insertRes = await client.query(
                `INSERT INTO food_items (id, couple_room_id, added_by, name, emoji, location, category, notes, is_favorite, eat_count)
                 VALUES ${valueRows.join(', ')}
                 RETURNING *`,
                params
            );
            createdItems.push(...insertRes.rows);
        });

        const io = getIO();
        if (io && createdItems.length > 0) {
            for (const item of createdItems) {
                io.to(`room:${roomId}`).except(`user:${userId}`).emit('food:sync', {
                    action: 'create',
                    item,
                });
            }
        }

        res.status(201).json({ success: true, count: createdItems.length, items: createdItems });
    } catch (err) {
        next(err);
    }
}

// DELETE /api/food/:id
async function remove(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;

        const result = await query(
            `UPDATE food_items
             SET is_deleted = TRUE
             WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE
             RETURNING *`,
            [id, roomId]
        );

        if (!result.rows.length) {
            return res.status(404).json({ error: 'Food item not found' });
        }

        const deletedItem = result.rows[0];
        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('food:sync', {
                action: 'delete',
                item: deletedItem,
            });
        }

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// PATCH /api/food/:id (explicit key presence allows clearing location/notes!)
async function update(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const body = req.body || {};
        const hasName = Object.prototype.hasOwnProperty.call(body, 'name');
        const hasEmoji = Object.prototype.hasOwnProperty.call(body, 'emoji') && typeof body.emoji === 'string' && body.emoji.trim().length > 0;
        const hasLocation = Object.prototype.hasOwnProperty.call(body, 'location');
        const hasCategory = Object.prototype.hasOwnProperty.call(body, 'category');
        const hasNotes = Object.prototype.hasOwnProperty.call(body, 'notes');
        const hasFavorite = Object.prototype.hasOwnProperty.call(body, 'is_favorite');
        const hasBudget = Object.prototype.hasOwnProperty.call(body, 'budget_tier');
        const hasTags = Object.prototype.hasOwnProperty.call(body, 'craving_tags');

        const result = await query(
            `UPDATE food_items
             SET name         = CASE WHEN $3 THEN $4 ELSE name END,
                 emoji        = CASE WHEN $5 THEN $6 ELSE emoji END,
                 location     = CASE WHEN $7 THEN $8 ELSE location END,
                 category     = CASE WHEN $9 THEN $10 ELSE category END,
                 notes        = CASE WHEN $11 THEN $12 ELSE notes END,
                 is_favorite  = CASE WHEN $13 THEN $14::boolean ELSE is_favorite END,
                 budget_tier  = CASE WHEN $15 THEN $16 ELSE budget_tier END,
                 craving_tags = CASE WHEN $17 THEN $18::jsonb ELSE craving_tags END
             WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE
             RETURNING *`,
            [
                id, roomId,
                hasName, hasName ? String(body.name || '').trim() : null,
                hasEmoji, hasEmoji ? body.emoji.trim() : null,
                hasLocation, hasLocation ? (typeof body.location === 'string' && body.location.trim() ? body.location.trim() : null) : null,
                hasCategory, hasCategory ? (body.category || 'Món chính') : null,
                hasNotes, hasNotes ? (typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim() : null) : null,
                hasFavorite, hasFavorite ? Boolean(body.is_favorite) : null,
                hasBudget, hasBudget ? (body.budget_tier || null) : null,
                hasTags, hasTags ? JSON.stringify(Array.isArray(body.craving_tags) ? body.craving_tags.slice(0, 8) : []) : null,
            ]
        );

        if (!result.rows.length) {
            return res.status(404).json({ error: 'Food item not found' });
        }

        const updated = result.rows[0];
        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('food:sync', {
                action: 'update',
                item: updated,
            });
        }

        res.json(updated);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/food/:id/toggle-eaten
async function toggleEaten(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;

        // Fetch current status
        const curRes = await query(
            'SELECT * FROM food_items WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE',
            [id, roomId]
        );
        if (!curRes.rows.length) {
            return res.status(404).json({ error: 'Food item not found' });
        }

        const current = curRes.rows[0];
        const nextIsEaten = !current.is_eaten;

        let updatedItem;
        if (nextIsEaten) {
            // Marked as eaten: increment eat_count, update last_eaten_at, insert history
            const result = await query(
                `UPDATE food_items
                 SET is_eaten = TRUE,
                     last_eaten_at = NOW(),
                     eat_count = COALESCE(eat_count, 0) + 1
                 WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE
                 RETURNING *`,
                [id, roomId]
            );
            updatedItem = result.rows[0];

            // Log into food_history
            await query(
                `INSERT INTO food_history (id, couple_room_id, food_id, food_name, food_emoji, eaten_by, eaten_at, notes)
                 VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7)`,
                [uuidv4(), roomId, id, updatedItem.name, updatedItem.emoji, userId, updatedItem.notes]
            );
        } else {
            // Reset to un-eaten (Crave again / Thèm ăn lại)
            const result = await query(
                `UPDATE food_items
                 SET is_eaten = FALSE
                 WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE
                 RETURNING *`,
                [id, roomId]
            );
            updatedItem = result.rows[0];
        }

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('food:sync', {
                action: 'update',
                item: updatedItem,
            });
        }

        res.json(updatedItem);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/food/:id/toggle-favorite
async function toggleFavorite(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;

        const result = await query(
            `UPDATE food_items
             SET is_favorite = NOT COALESCE(is_favorite, FALSE)
             WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE
             RETURNING *`,
            [id, roomId]
        );

        if (!result.rows.length) {
            return res.status(404).json({ error: 'Food item not found' });
        }

        const updated = result.rows[0];
        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('food:sync', {
                action: 'update',
                item: updated,
            });
        }

        res.json(updated);
    } catch (err) {
        next(err);
    }
}

// GET /api/food/history - Meal history log
async function getHistory(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;

        const countRes = await query(
            'SELECT COUNT(*)::int AS total FROM food_history WHERE couple_room_id = $1 AND is_deleted = FALSE',
            [roomId]
        );
        const total = countRes.rows[0]?.total || 0;

        const result = await query(
            `SELECT fh.*, u.display_name AS eaten_by_name
             FROM food_history fh
             LEFT JOIN users u ON fh.eaten_by = u.id
             WHERE fh.couple_room_id = $1 AND fh.is_deleted = FALSE
             ORDER BY fh.eaten_at DESC
             LIMIT $2 OFFSET $3`,
            [roomId, limit, offset]
        );

        res.json({
            items: result.rows,
            total,
            page,
            limit,
            total_pages: Math.ceil(total / limit) || 1,
        });
    } catch (err) {
        next(err);
    }
}

// GET /api/food/spin – random food picker with mode & category filter
async function spin(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const { mode, category } = req.query; // mode: 'all' | 'uneaten' | 'favorite' | 'category'

        let whereClause = 'WHERE fi.couple_room_id = $1 AND fi.is_deleted = FALSE';
        const params = [roomId];

        if (mode === 'uneaten') {
            whereClause += " AND (fi.is_eaten = FALSE OR fi.last_eaten_at < NOW() - INTERVAL '3 days')";
        } else if (mode === 'favorite') {
            whereClause += ' AND fi.is_favorite = TRUE';
        } else if (category && category !== 'Tất cả') {
            params.push(category);
            whereClause += ` AND fi.category = $${params.length}`;
        }

        const hasFilters = Boolean(
            (mode && mode !== 'all') || (category && category !== 'Tất cả')
        );

        const eligibleCountResult = await query(
            `SELECT COUNT(*)::int AS total FROM food_items fi ${whereClause}`,
            params
        );

        const totalEligible = eligibleCountResult.rows[0]?.total || 0;
        if (totalEligible <= 0) {
            if (!hasFilters) {
                return res.status(404).json({ error: 'Chưa có món ăn nào. Hãy thêm vào nhé!' });
            }

            // Fallback: pick any non-deleted food item in room
            const fallbackCount = await query(
                'SELECT COUNT(*)::int AS total FROM food_items WHERE couple_room_id = $1 AND is_deleted = FALSE',
                [roomId]
            );
            const totalFallback = fallbackCount.rows[0]?.total || 0;
            if (totalFallback <= 0) {
                return res.status(404).json({ error: 'Chưa có món ăn nào. Hãy thêm vào nhé!' });
            }

            const fbOffset = randomInt(totalFallback);
            const fbResult = await query(
                `SELECT fi.*, u.display_name AS added_by_name
                 FROM food_items fi
                 JOIN users u ON fi.added_by = u.id
                 WHERE fi.couple_room_id = $1 AND fi.is_deleted = FALSE
                 ORDER BY fi.created_at DESC, fi.id DESC
                 LIMIT 1 OFFSET $2`,
                [roomId, fbOffset]
            );
            return res.json({ item: fbResult.rows[0] });
        }

        const offset = randomInt(totalEligible);
        const listParams = [...params, offset];
        const result = await query(
            `SELECT fi.*, u.display_name AS added_by_name
             FROM food_items fi
             JOIN users u ON fi.added_by = u.id
             ${whereClause}
             ORDER BY fi.created_at DESC, fi.id DESC
             LIMIT 1 OFFSET $${listParams.length}`,
            listParams
        );

        if (!result.rows.length) {
            const fbResult = await query(
                `SELECT fi.*, u.display_name AS added_by_name
                 FROM food_items fi
                 JOIN users u ON fi.added_by = u.id
                 WHERE fi.couple_room_id = $1 AND fi.is_deleted = FALSE
                 ORDER BY fi.created_at DESC, fi.id DESC
                 LIMIT 1`,
                [roomId]
            );
            return res.json({ item: fbResult.rows[0] });
        }

        res.json({ item: result.rows[0] });
    } catch (err) {
        next(err);
    }
}

// POST /api/food/:id/eat – ALWAYS records a confirmed meal + increments eat_count inside a transaction!
async function recordMealEaten(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const rating = req.body?.rating != null ? Math.min(5, Math.max(1, parseInt(req.body.rating, 10) || 5)) : null;
        const reviewNote = typeof req.body?.review_note === 'string' && req.body.review_note.trim()
            ? req.body.review_note.trim().slice(0, 500)
            : null;

        const txOut = await transaction(async (client) => {
            const up = await client.query(
                `UPDATE food_items
                 SET is_eaten = TRUE,
                     last_eaten_at = NOW(),
                     eat_count = COALESCE(eat_count, 0) + 1
                 WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE
                 RETURNING *`,
                [id, roomId]
            );
            if (!up.rows.length) return null;
            const item = up.rows[0];
            const hist = await client.query(
                `INSERT INTO food_history (id, couple_room_id, food_id, food_name, food_emoji, eaten_by, eaten_at, notes, rating, review_note)
                 VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7, $8, $9)
                 RETURNING *`,
                [uuidv4(), roomId, id, item.name, item.emoji, userId, reviewNote || item.notes, rating, reviewNote]
            );
            return { item, historyEntry: hist.rows[0] };
        });

        if (!txOut) {
            return res.status(404).json({ error: 'Food item not found' });
        }

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('food:sync', {
                action: 'eaten',
                item: txOut.item,
                historyEntry: txOut.historyEntry,
            });
        }

        res.json({ ...txOut.item, history_entry: txOut.historyEntry });
    } catch (err) {
        next(err);
    }
}

// GET /api/food/propose – retrieve active pending meal proposal for the room
async function getPendingProposal(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const r = await query('SELECT pending_food_proposal FROM couple_rooms WHERE id = $1', [roomId]);
        const proposal = r.rows[0]?.pending_food_proposal || null;
        // Auto-expire proposals older than 6 hours
        if (proposal?.proposedAt && (Date.now() - Date.parse(proposal.proposedAt)) > 6 * 3600 * 1000) {
            await query('UPDATE couple_rooms SET pending_food_proposal = NULL WHERE id = $1', [roomId]);
            return res.json({ proposal: null });
        }
        res.json({ proposal });
    } catch (err) {
        next(err);
    }
}

// POST /api/food/propose – persist meal invitation + broadcast socket + offline FCM
async function proposeMeal(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const senderName = req.dbUser.display_name || 'Người ấy';
        const { foodName, emoji, category, location, foodId } = req.body;

        const proposal = {
            id: uuidv4(),
            senderId: userId,
            senderName,
            foodId: foodId || null,
            foodName: String(foodName || 'Món ngon').trim(),
            emoji: emoji || '🍜',
            category: category || '',
            location: location || '',
            status: 'pending',
            proposedAt: new Date().toISOString(),
        };

        await query('UPDATE couple_rooms SET pending_food_proposal = $2::jsonb WHERE id = $1', [
            roomId,
            JSON.stringify(proposal),
        ]);

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('food:proposed', proposal);
        }

        try {
            const partnerRes = await query(
                `SELECT u.id, u.fcm_token FROM users u
                 JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                 WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active' LIMIT 1`,
                [roomId, userId]
            );
            const partner = partnerRes.rows[0];
            if (partner?.fcm_token && !isUserOnline(partner.id)) {
                await sendPushNotification({
                    token: partner.fcm_token,
                    title: `${proposal.emoji} Kèo ăn uống từ ${senderName}!`,
                    body: `${senderName} rủ bạn đi ăn ${proposal.foodName}. Vào duyệt liền nhé 💕`,
                    data: {
                        type: 'FOOD_PROPOSE',
                        foodName: proposal.foodName,
                        emoji: proposal.emoji,
                        category: proposal.category,
                        location: proposal.location,
                        senderName,
                    },
                });
            }
        } catch (fcmErr) {
            logger.warn(`[Food] propose FCM error: ${fcmErr.message}`);
        }

        res.status(201).json({ success: true, proposal });
    } catch (err) {
        next(err);
    }
}

// POST /api/food/propose/respond – accept/decline pending proposal + notify proposer (socket + FCM!)
async function respondProposal(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const responderName = req.dbUser.display_name || 'Người ấy';
        const accepted = Boolean(req.body.accepted);

        const r = await query('SELECT pending_food_proposal FROM couple_rooms WHERE id = $1', [roomId]);
        const current = r.rows[0]?.pending_food_proposal || null;

        const nextProposal = current
            ? {
                ...current,
                status: accepted ? 'accepted' : 'declined',
                responderId: userId,
                responderName,
                respondedAt: new Date().toISOString(),
            }
            : null;

        await query('UPDATE couple_rooms SET pending_food_proposal = $2::jsonb WHERE id = $1', [
            roomId,
            accepted && nextProposal ? JSON.stringify(nextProposal) : null,
        ]);

        const payload = {
            responderId: userId,
            responderName,
            foodName: current?.foodName || req.body.foodName || 'Món ăn',
            emoji: current?.emoji || req.body.emoji || '🍜',
            location: current?.location || '',
            accepted,
            respondedAt: new Date().toISOString(),
        };

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('food:responded', payload);
        }

        try {
            const partnerRes = await query(
                `SELECT u.id, u.fcm_token FROM users u
                 JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                 WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active' LIMIT 1`,
                [roomId, userId]
            );
            const partner = partnerRes.rows[0];
            if (partner?.fcm_token && !isUserOnline(partner.id)) {
                await sendPushNotification({
                    token: partner.fcm_token,
                    title: accepted
                        ? `🎉 ${responderName} chốt kèo ${payload.foodName}!`
                        : `🙈 ${responderName} muốn đổi món khác`,
                    body: accepted
                        ? `Chuẩn bị đi ăn ${payload.foodName} thôi nào 💕`
                        : `Vào LOVE+ rút lại lá bài món mới nha ✨`,
                    data: { type: 'FOOD_PROPOSE', foodName: payload.foodName, accepted: String(accepted) },
                });
            }
        } catch (fcmErr) {
            logger.warn(`[Food] respond FCM error: ${fcmErr.message}`);
        }

        res.json({ success: true, proposal: accepted ? nextProposal : null, response: payload });
    } catch (err) {
        next(err);
    }
}

// Backward-compatible markEaten
async function markEaten(req, res, next) {
    return toggleEaten(req, res, next);
}

module.exports = {
    list,
    create,
    importPack,
    remove,
    spin,
    update,
    markEaten,
    recordMealEaten,
    toggleEaten,
    toggleFavorite,
    getHistory,
    getPendingProposal,
    proposeMeal,
    respondProposal,
};
