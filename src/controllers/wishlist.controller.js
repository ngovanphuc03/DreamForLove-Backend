const { query, transaction } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { getIO, isUserOnline } = require('../socket/socket.handler');
const { sendPushNotification } = require('../config/firebase');
const logger = require('../config/logger');
const { awardLoveCoins, REWARD_PRESETS } = require('../services/loveCoinReward.service');
const { fetchLinkPreview } = require('../services/linkPreview.service');

// Premium limits removed — all features free for everyone

// GET /api/wishlist?page=1&limit=20
async function list(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;
        const owner = req.query.owner;

        let whereClause = 'WHERE wi.couple_room_id = $1 AND wi.is_deleted = FALSE';
        const params = [roomId];
        if (owner === 'mine') {
            params.push(userId);
            whereClause += ` AND wi.added_by = $${params.length}`;
        } else if (owner === 'partner') {
            params.push(userId);
            whereClause += ` AND wi.added_by != $${params.length}`;
        }

        // Total count (for pagination meta)
        const countResult = await query(
            `SELECT COUNT(*)::int AS total FROM wish_items wi ${whereClause}`,
            params
        );
        const total = countResult.rows[0].total;

        const listParams = [...params, limit, offset];
        const result = await query(
            `SELECT wi.*,
              u.display_name AS added_by_name
       FROM wish_items wi
       JOIN users u ON wi.added_by = u.id
       ${whereClause}
       ORDER BY
         wi.is_bought ASC,
         CASE wi.priority WHEN 'high' THEN 0 WHEN 'mid' THEN 1 ELSE 2 END,
         wi.created_at DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
            listParams
        );

        // Mask secret_claimed details from the wish owner so surprise is NEVER spoiled!
        let partnerSecretClaimCount = 0;
        const sanitizedRows = result.rows.map((row) => {
            if (row.claim_status === 'secret_claimed' && row.added_by === userId) {
                partnerSecretClaimCount += 1;
                return {
                    ...row,
                    claim_status: 'open',
                    claimed_by: null,
                    claimed_at: null,
                };
            }
            return row;
        });

        res.json({
            items: sanitizedRows,
            my_user_id: userId,
            secret_preparing_count: partnerSecretClaimCount,
            is_premium: true,
            count: sanitizedRows.length,
            total,
            page,
            limit,
            total_pages: Math.ceil(total / limit),
            free_limit: null,
        });
    } catch (err) {
        next(err);
    }
}

// POST /api/wishlist
async function create(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const { name, category, price, priority, image_url, product_url, occasion, gift_note } = req.body;

        const result = await query(
            `INSERT INTO wish_items
         (id, couple_room_id, added_by, name, category, price, priority, image_url, product_url, occasion, gift_note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
            [
                uuidv4(),
                roomId,
                userId,
                name,
                category || 'Khác',
                price || 0,
                priority || 'low',
                image_url || null,
                product_url || null,
                occasion || null,
                gift_note || null,
            ]
        );

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('wishlist:sync', {
                action: 'create',
                item: result.rows[0],
            });
        }

        // FCM push khi tạo ước mơ
        try {
            const partnerRes = await query(
                `SELECT u.id, u.fcm_token FROM users u
                 JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                 WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active' LIMIT 1`,
                [roomId, userId]
            );
            if (partnerRes.rows.length) {
                const partner = partnerRes.rows[0];
                if (!isUserOnline(partner.id) && partner.fcm_token) {
                    const senderName = req.dbUser.display_name || 'Người ấy';
                    await sendPushNotification({
                        token: partner.fcm_token,
                        title: `✨ ${senderName} thêm ước mơ mới!`,
                        body: `"${name}" — Vào xem & đánh dấu yêu thích nhé 💕`,
                        data: { type: 'WISHLIST_CREATED', wishName: String(name || '') },
                    });
                }
            }
        } catch (fcmErr) {
            logger.error(`[Wishlist] FCM push error: ${fcmErr.message}`);
        }

        res.status(201).json(result.rows[0]);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/wishlist/:id/bought
async function markBought(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const desiredBought = req.body?.is_bought === false ? false : true;

        const txResult = await transaction(async (client) => {
            const currentResult = await client.query(
                `SELECT id, is_bought
                 FROM wish_items
                 WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE
                 FOR UPDATE`,
                [id, roomId]
            );

            if (!currentResult.rows.length) {
                return { notFound: true };
            }

            const wasBought = currentResult.rows[0].is_bought === true;
            const updatedResult = await client.query(
                `UPDATE wish_items
                 SET is_bought = $3,
                     claim_status = CASE WHEN $3 THEN 'gifted' ELSE 'open' END,
                     bought_at = CASE WHEN $3 THEN NOW() ELSE NULL END,
                     updated_at = NOW()
                 WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE
                 RETURNING *`,
                [id, roomId, desiredBought]
            );

            const item = updatedResult.rows[0];
            let rewardResult = null;
            if (!wasBought && desiredBought) {
                rewardResult = await awardLoveCoins({
                    client,
                    coupleRoomId: roomId,
                    rewardType: REWARD_PRESETS.wishlistBought.type,
                    rewardKey: id,
                    coins: REWARD_PRESETS.wishlistBought.coins,
                    awardedBy: userId,
                    metadata: {
                        source: 'wishlist.markBought',
                    },
                });
            }

            return { item, rewardResult };
        });

        if (txResult.notFound) {
            return res.status(404).json({ error: 'Wish item not found' });
        }

        const resultItem = txResult.item;

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('wishlist:sync', {
                action: 'update',
                item: resultItem,
            });
        }

        // FCM push khi đánh dấu đã mua
        if (desiredBought && resultItem) {
            try {
                const partnerRes = await query(
                    `SELECT u.id, u.fcm_token FROM users u
                     JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                     WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active' LIMIT 1`,
                    [roomId, userId]
                );
                if (partnerRes.rows.length) {
                    const partner = partnerRes.rows[0];
                    if (!isUserOnline(partner.id) && partner.fcm_token) {
                        const buyerName = req.dbUser.display_name || 'Người ấy';
                        await sendPushNotification({
                            token: partner.fcm_token,
                            title: `🎁 ${buyerName} đã thực hiện ước mơ!`,
                            body: `"${resultItem.name}" đã được mua rồi 🎉💕`,
                            data: { type: 'WISHLIST_BOUGHT', wishName: String(resultItem.name || '') },
                        });
                    }
                }
            } catch (fcmErr) {
                logger.error(`[Wishlist] FCM bought push error: ${fcmErr.message}`);
            }
        }

        res.json({
            ...resultItem,
            reward_coins: txResult.rewardResult?.awarded ? txResult.rewardResult.coins : 0,
        });
    } catch (err) {
        next(err);
    }
}

// DELETE /api/wishlist/:id
async function remove(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;

        const result = await query(
            `UPDATE wish_items
       SET is_deleted = TRUE, updated_at = NOW()
       WHERE id = $1 AND couple_room_id = $2 AND added_by = $3 AND is_deleted = FALSE
       RETURNING *`,
            [id, roomId, userId]
        );

        if (!result.rows.length) {
            const ownershipCheck = await query(
                `SELECT id, added_by
                     FROM wish_items
                     WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE`,
                [id, roomId]
            );

            if (ownershipCheck.rows.length) {
                return res.status(403).json({
                    error: 'Bạn chỉ có thể xóa wishlist của mình / You can only delete your own wishlist item',
                });
            }

            return res.status(404).json({ error: 'Wish item not found' });
        }

        const deletedItem = result.rows[0];
        if (deletedItem) {
            const io = getIO();
            if (io) {
                io.to(`room:${roomId}`).except(`user:${userId}`).emit('wishlist:sync', {
                    action: 'delete',
                    item: deletedItem,
                });
            }
        }

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// PATCH /api/wishlist/:id/claim – 3-stage secret gift lifecycle ('open' | 'secret_claimed' | 'gifted')
async function updateClaimStatus(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const { claim_status, thank_you_note } = req.body;

        const isGifted = claim_status === 'gifted';
        const isSecretClaim = claim_status === 'secret_claimed';

        const result = await query(
            `UPDATE wish_items
             SET claim_status = $3,
                 claimed_by = CASE WHEN $3 = 'open' THEN NULL ELSE COALESCE(claimed_by, $4) END,
                 claimed_at = CASE WHEN $3 = 'open' THEN NULL ELSE COALESCE(claimed_at, NOW()) END,
                 is_bought = $5,
                 bought_at = CASE WHEN $5 THEN COALESCE(bought_at, NOW()) ELSE NULL END,
                 thank_you_note = COALESCE($6, thank_you_note),
                 updated_at = NOW()
             WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE
             RETURNING *`,
            [id, roomId, claim_status, userId, isGifted, thank_you_note ?? null]
        );

        if (!result.rows.length) {
            return res.status(404).json({ error: 'Wish item not found' });
        }

        const item = result.rows[0];
        const io = getIO();
        // NEVER leak which item was secret_claimed to the wish owner!
        if (io && !isSecretClaim) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('wishlist:sync', {
                action: 'update',
                item,
            });
        } else if (io && isSecretClaim) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('wishlist:secret_teaser', {
                secret_preparing: true,
            });
        }

        if (isGifted) {
            try {
                const partnerRes = await query(
                    `SELECT u.id, u.fcm_token FROM users u
                     JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                     WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active' LIMIT 1`,
                    [roomId, userId]
                );
                const partner = partnerRes.rows[0];
                if (partner && !isUserOnline(partner.id) && partner.fcm_token) {
                    const buyerName = req.dbUser.display_name || 'Người ấy';
                    await sendPushNotification({
                        token: partner.fcm_token,
                        title: `🎁 ${buyerName} vừa mở khóa món quà tặng bạn!`,
                        body: `"${item.name}" đã được chuẩn bị dành riêng cho bạn 💕`,
                        data: { type: 'WISHLIST_BOUGHT', wishName: String(item.name || '') },
                    });
                }
            } catch (fcmErr) {
                logger.error(`[Wishlist] claim push error: ${fcmErr.message}`);
            }
        }

        res.json(item);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/wishlist/:id
async function update(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const body = req.body || {};
        const hasName = Object.prototype.hasOwnProperty.call(body, 'name');
        const hasCategory = Object.prototype.hasOwnProperty.call(body, 'category');
        const hasPrice = Object.prototype.hasOwnProperty.call(body, 'price');
        const hasPriority = Object.prototype.hasOwnProperty.call(body, 'priority');
        const hasImage = Object.prototype.hasOwnProperty.call(body, 'image_url');
        const hasProduct = Object.prototype.hasOwnProperty.call(body, 'product_url');
        const hasOccasion = Object.prototype.hasOwnProperty.call(body, 'occasion');
        const hasGiftNote = Object.prototype.hasOwnProperty.call(body, 'gift_note');

        const result = await query(
            `UPDATE wish_items
             SET name        = CASE WHEN $4 THEN $5 ELSE name END,
                 category    = CASE WHEN $6 THEN $7 ELSE category END,
                 price       = CASE WHEN $8 THEN $9::numeric ELSE price END,
                 priority    = CASE WHEN $10 THEN $11::wish_priority ELSE priority END,
                 image_url   = CASE WHEN $12 THEN $13 ELSE image_url END,
                 product_url = CASE WHEN $14 THEN $15 ELSE product_url END,
                 occasion    = CASE WHEN $16 THEN $17 ELSE occasion END,
                 gift_note   = CASE WHEN $18 THEN $19 ELSE gift_note END,
                 updated_at  = NOW()
             WHERE id = $1 AND couple_room_id = $2 AND added_by = $3 AND is_deleted = FALSE
             RETURNING *`,
            [
                id, roomId, userId,
                hasName, hasName ? body.name : null,
                hasCategory, hasCategory ? (body.category || 'Khác') : null,
                hasPrice, hasPrice ? (body.price ?? 0) : null,
                hasPriority, hasPriority ? (body.priority || 'low') : null,
                hasImage, hasImage ? (body.image_url || null) : null,
                hasProduct, hasProduct ? (body.product_url || null) : null,
                hasOccasion, hasOccasion ? (body.occasion || null) : null,
                hasGiftNote, hasGiftNote ? (body.gift_note || null) : null,
            ]
        );

        if (!result.rows.length) {
            const existsCheck = await query(
                'SELECT id FROM wish_items WHERE id = $1 AND couple_room_id = $2 AND is_deleted = FALSE',
                [id, roomId]
            );
            if (existsCheck.rows.length) {
                return res.status(403).json({ error: 'Bạn chỉ có thể sửa điều ước của chính mình' });
            }
            return res.status(404).json({ error: 'Wish item not found' });
        }

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('wishlist:sync', {
                action: 'update',
                item: result.rows[0],
            });
        }

        res.json(result.rows[0]);
    } catch (err) {
        next(err);
    }
}

// POST /api/wishlist/preview-link
async function previewLink(req, res, next) {
    try {
        const result = await fetchLinkPreview(req.body.url);
        return res.json(result);
    } catch (err) {
        if (err && err.code === 'INVALID_URL') {
            return res.status(400).json({ error: err.message });
        }
        return next(err);
    }
}

module.exports = { list, create, markBought, updateClaimStatus, remove, update, previewLink };
