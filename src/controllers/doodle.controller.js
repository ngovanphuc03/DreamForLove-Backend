const { query } = require('../config/database');
const { getIO, clearLiveDoodleRoom } = require('../socket/socket.handler');
const logger = require('../config/logger');
const { getPartner } = require('../services/partner.service');
const { sendPushNotification } = require('../config/firebase');

const MAX_STROKES = 1200;
const MAX_TOTAL_POINTS = 60000;
const MAX_IMAGE_BASE64_CHARS = 3500000;
const MAX_GAME_META_CHARS = 32000;

const VALID_PAPER_STYLES = new Set([
    'caroGrid',
    'parchment',
    'blushSakura',
    'darkNeon',
    'loveDots',
]);

const VALID_HISTORY_FILTERS = new Set(['all', 'coop', 'secret', 'pinned']);

function resolvePaperStyle(rawPaperStyle, parsedStrokes) {
    if (typeof rawPaperStyle === 'string' && VALID_PAPER_STYLES.has(rawPaperStyle)) {
        return rawPaperStyle;
    }
    if (Array.isArray(parsedStrokes)) {
        for (let i = parsedStrokes.length - 1; i >= 0; i--) {
            const candidate = parsedStrokes[i]?.paperStyle || parsedStrokes[i]?.paper_style;
            if (typeof candidate === 'string' && VALID_PAPER_STYLES.has(candidate)) {
                return candidate;
            }
        }
    }
    return 'caroGrid';
}

/**
 * GET /api/doodles/latest
 * Get the most recent doodle for the couple room
 */
async function getLatestDoodle(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const result = await query(
            `SELECT * FROM love_doodles 
             WHERE couple_room_id = $1 
             ORDER BY created_at DESC 
             LIMIT 1`,
            [roomId]
        );

        res.json({ doodle: result.rows[0] || null });
    } catch (err) {
        next(err);
    }
}

/**
 * GET /api/doodles/history
 * Get paginated list of doodles for the couple room
 * Optional query: filter=all|coop|secret|pinned
 */
async function getDoodleHistory(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
        const offset = (page - 1) * limit;

        const rawFilter = typeof req.query.filter === 'string'
            ? req.query.filter.trim().toLowerCase()
            : 'all';
        const filter = VALID_HISTORY_FILTERS.has(rawFilter) ? rawFilter : 'all';

        let filterClause = '';
        if (filter === 'coop') {
            filterClause = ' AND is_chain = TRUE';
        } else if (filter === 'secret') {
            filterClause = ' AND is_secret = TRUE';
        } else if (filter === 'pinned') {
            filterClause = ' AND is_pinned = TRUE';
        }

        const countResult = await query(
            `SELECT COUNT(*) FROM love_doodles WHERE couple_room_id = $1${filterClause}`,
            [roomId]
        );
        const total = parseInt(countResult.rows[0].count, 10) || 0;

        const result = await query(
            `SELECT id, couple_room_id, sender_id, sender_name, image_base64,
                    is_chain, is_secret, secret_revealed_at, secret_revealed_by,
                    reactions, game_mode, game_meta, is_pinned,
                    parent_doodle_id, paper_style, created_at
             FROM love_doodles
             WHERE couple_room_id = $1${filterClause}
             ORDER BY created_at DESC
             LIMIT $2 OFFSET $3`,
            [roomId, limit, offset]
        );

        res.json({
            doodles: result.rows,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        });
    } catch (err) {
        next(err);
    }
}

/**
 * GET /api/doodles/:id
 * Get full doodle data including detailed strokes for timelapse playback
 */
async function getDoodleById(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const { id } = req.params;

        const result = await query(
            'SELECT * FROM love_doodles WHERE id = $1 AND couple_room_id = $2',
            [id, roomId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Doodle not found' });
        }

        res.json({ doodle: result.rows[0] });
    } catch (err) {
        next(err);
    }
}

/**
 * POST /api/doodles
 * Create a new doodle or chain doodle
 */
async function createDoodle(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const senderId = req.dbUser.id;
        const senderName = req.dbUser.display_name || 'Người ấy';
        const {
            strokes_data,
            image_base64,
            is_chain,
            is_secret,
            parent_doodle_id,
            paper_style,
            game_mode,
            game_meta,
        } = req.body;

        const rawGameMode = game_mode !== undefined ? game_mode : req.body.gameMode;
        const rawGameMeta = game_meta !== undefined ? game_meta : req.body.gameMeta;

        if (!strokes_data && !image_base64) {
            return res.status(400).json({ error: 'strokes_data or image_base64 is required' });
        }

        if (typeof image_base64 === 'string' && image_base64.length > MAX_IMAGE_BASE64_CHARS) {
            return res.status(413).json({
                error: 'Doodle image payload exceeds size limit',
                code: 'IMAGE_TOO_LARGE',
            });
        }

        let normalizedGameMode = null;
        if (rawGameMode !== undefined && rawGameMode !== null && rawGameMode !== '') {
            if (typeof rawGameMode !== 'string' || rawGameMode.trim().length > 32) {
                return res.status(400).json({ error: 'game_mode must be a string up to 32 characters' });
            }
            normalizedGameMode = rawGameMode.trim();
        }

        let normalizedGameMetaJson = null;
        if (rawGameMeta !== undefined && rawGameMeta !== null) {
            if (typeof rawGameMeta !== 'object' || Array.isArray(rawGameMeta)) {
                return res.status(400).json({ error: 'game_meta must be an object or null' });
            }
            const serializedMeta = JSON.stringify(rawGameMeta);
            if (serializedMeta.length > MAX_GAME_META_CHARS) {
                return res.status(413).json({
                    error: 'game_meta exceeds size limit',
                    code: 'GAME_META_TOO_LARGE',
                });
            }
            normalizedGameMetaJson = serializedMeta;
        }

        let parsedStrokes = [];
        if (strokes_data !== undefined && strokes_data !== null) {
            if (typeof strokes_data === 'string') {
                try {
                    parsedStrokes = JSON.parse(strokes_data);
                } catch (_) {
                    return res.status(400).json({ error: 'strokes_data must be valid JSON array' });
                }
            } else {
                parsedStrokes = strokes_data;
            }
            if (!Array.isArray(parsedStrokes)) {
                return res.status(400).json({ error: 'strokes_data must be an array' });
            }
            if (parsedStrokes.length > MAX_STROKES) {
                return res.status(413).json({
                    error: 'Too many strokes in doodle',
                    code: 'STROKES_LIMIT',
                });
            }
            let totalPoints = 0;
            for (const s of parsedStrokes) {
                if (s && Array.isArray(s.points)) {
                    totalPoints += s.points.length;
                    if (totalPoints > MAX_TOTAL_POINTS) {
                        return res.status(413).json({
                            error: 'Doodle stroke data exceeds point limit',
                            code: 'POINTS_LIMIT',
                        });
                    }
                }
            }
        }

        if (parent_doodle_id) {
            const parentCheck = await query(
                'SELECT 1 FROM love_doodles WHERE id = $1 AND couple_room_id = $2',
                [parent_doodle_id, roomId]
            );
            if (!parentCheck.rows.length) {
                return res.status(404).json({ error: 'Parent doodle not found in this room' });
            }
        }

        const strokesJson = JSON.stringify(parsedStrokes);
        const resolvedPaper = resolvePaperStyle(paper_style, parsedStrokes);

        const result = await query(
            `INSERT INTO love_doodles
             (couple_room_id, sender_id, sender_name, strokes_data, image_base64, is_chain, is_secret, parent_doodle_id, paper_style, game_mode, game_meta, created_at, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11::jsonb, NOW(), NOW())
             RETURNING *`,
            [
                roomId,
                senderId,
                senderName,
                strokesJson,
                image_base64 || null,
                Boolean(is_chain),
                Boolean(is_secret),
                parent_doodle_id || null,
                resolvedPaper,
                normalizedGameMode,
                normalizedGameMetaJson,
            ]
        );

        const newDoodle = result.rows[0];

        // 1. Clear live co-draw room state & notify partner so open live canvas finishes cleanly
        if (typeof clearLiveDoodleRoom === 'function') {
            clearLiveDoodleRoom(roomId);
        }

        const io = getIO();
        if (io) {
            const eventName = is_chain ? 'doodle:chain_update' : 'doodle:new';
            io.to(`room:${roomId}`).except(`user:${senderId}`).emit(eventName, {
                doodle: newDoodle,
                senderId,
                senderName,
            });
            io.to(`room:${roomId}`).except(`user:${senderId}`).emit('doodle:live_committed', {
                doodleId: newDoodle.id,
                senderId,
                senderName,
            });
            logger.info(`[Socket] Emitted ${eventName} and doodle:live_committed to room:${roomId}`);
        }

        // 2. Send push notification to partner in background (correct getPartner(userId, roomId) + 2-arg sendPushNotification)
        (async () => {
            try {
                const partner = await getPartner(senderId, roomId);
                if (partner && partner.fcm_token) {
                    const isSecretFlag = Boolean(is_secret);
                    const title = isSecretFlag
                        ? `🎁 ${senderName} gửi một bức vẽ bí mật!`
                        : is_chain
                            ? `🎨 ${senderName} vừa vẽ tiếp vào bức tranh!`
                            : `🎨 Mảnh giấy vẽ mới từ ${senderName}!`;
                    const body = isSecretFlag
                        ? 'Mở LOVE+ và dùng ngón tay cào lớp nhũ để khám phá nhé ✨'
                        : is_chain
                            ? 'Hai bạn vừa hoàn thành một bức tranh đồng sáng tác! Vào xem nhé 💕'
                            : 'Mở app để xem nét vẽ tay ngọt ngào ngay nào ✨';

                    await sendPushNotification({
                        token: partner.fcm_token,
                        title,
                        body,
                        data: {
                            type: 'doodle',
                            doodleId: String(newDoodle.id),
                            roomId: String(roomId),
                            senderName: String(senderName),
                            isChain: String(Boolean(is_chain)),
                            isSecret: String(isSecretFlag),
                        },
                    });
                }
            } catch (notifyErr) {
                logger.warn(`[Doodle] Push notification error: ${notifyErr.message}`);
            }
        })();

        res.status(201).json({
            success: true,
            doodle: newDoodle,
        });
    } catch (err) {
        next(err);
    }
}

/**
 * POST /api/doodles/:id/reveal
 * Persist secret doodle reveal timestamp/actor & notify original sender
 */
async function revealSecretDoodle(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const revealedByName = req.dbUser.display_name || 'Người ấy';
        const { id } = req.params;

        const existingRes = await query(
            'SELECT * FROM love_doodles WHERE id = $1 AND couple_room_id = $2',
            [id, roomId]
        );
        if (!existingRes.rows.length) {
            return res.status(404).json({ error: 'Doodle not found' });
        }

        const existing = existingRes.rows[0];
        // Sender viewing own secret or doodle already revealed: return row cleanly without re-notifying
        if (existing.sender_id === userId || existing.secret_revealed_at) {
            return res.json({
                success: true,
                id: existing.id,
                alreadyRevealed: Boolean(existing.secret_revealed_at),
                revealedAt: existing.secret_revealed_at || null,
                revealedBy: existing.secret_revealed_by || null,
                doodle: existing,
            });
        }

        const updateRes = await query(
            `UPDATE love_doodles
             SET secret_revealed_at = COALESCE(secret_revealed_at, NOW()),
                 secret_revealed_by = COALESCE(secret_revealed_by, $3),
                 updated_at = NOW()
             WHERE id = $1
               AND couple_room_id = $2
               AND sender_id != $3
               AND secret_revealed_at IS NULL
             RETURNING *`,
            [id, roomId, userId]
        );

        if (!updateRes.rows.length) {
            // Concurrent request already revealed it; fetch latest row cleanly
            const currentRes = await query(
                'SELECT * FROM love_doodles WHERE id = $1 AND couple_room_id = $2',
                [id, roomId]
            );
            const current = currentRes.rows[0] || existing;
            return res.json({
                success: true,
                id: current.id,
                alreadyRevealed: Boolean(current.secret_revealed_at),
                revealedAt: current.secret_revealed_at || null,
                revealedBy: current.secret_revealed_by || null,
                doodle: current,
            });
        }

        const updated = updateRes.rows[0];
        const revealedAt = updated.secret_revealed_at
            ? new Date(updated.secret_revealed_at).toISOString()
            : new Date().toISOString();

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('doodle:secret_revealed', {
                id: updated.id,
                revealedBy: userId,
                revealedByName,
                revealedAt,
            });
            logger.info(`[Socket] Emitted doodle:secret_revealed (${updated.id}) to room:${roomId}`);
        }

        // Notify original sender via FCM in background
        (async () => {
            try {
                const senderRes = await query(
                    'SELECT id, fcm_token FROM users WHERE id = $1 LIMIT 1',
                    [existing.sender_id]
                );
                const sender = senderRes.rows[0];
                if (sender && sender.fcm_token) {
                    await sendPushNotification({
                        token: sender.fcm_token,
                        title: `✨ ${revealedByName} vừa cào mở bức vẽ bí mật của bạn!`,
                        body: 'Mở LOVE+ xem phản ứng của người ấy ngay nhé 💕',
                        data: {
                            type: 'DOODLE_SECRET_REVEALED',
                            doodleId: String(updated.id),
                            senderName: String(revealedByName),
                        },
                    });
                }
            } catch (notifyErr) {
                logger.warn(`[Doodle] Secret reveal push error: ${notifyErr.message}`);
            }
        })();

        res.json({
            success: true,
            id: updated.id,
            alreadyRevealed: false,
            revealedAt,
            revealedBy: updated.secret_revealed_by,
            doodle: updated,
        });
    } catch (err) {
        next(err);
    }
}

/**
 * POST /api/doodles/:id/react
 * Upsert or remove a couple emoji reaction on a doodle
 */
async function reactToDoodle(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const displayName = req.dbUser.display_name || 'Người ấy';
        const { id } = req.params;
        const remove = req.body?.remove === true;
        const emoji = typeof req.body?.emoji === 'string' ? req.body.emoji.trim() : '';

        if (!remove && (emoji.length < 1 || emoji.length > 12)) {
            return res.status(400).json({ error: 'emoji must be a string between 1 and 12 characters' });
        }

        const existingRes = await query(
            'SELECT id, couple_room_id, reactions FROM love_doodles WHERE id = $1 AND couple_room_id = $2',
            [id, roomId]
        );
        if (!existingRes.rows.length) {
            return res.status(404).json({ error: 'Doodle not found' });
        }

        const existing = existingRes.rows[0];
        const currentReactions = Array.isArray(existing.reactions) ? existing.reactions : [];
        const withoutUser = currentReactions.filter((r) => r && r.userId !== userId);
        const nextReactions = remove
            ? withoutUser
            : [
                ...withoutUser,
                {
                    userId,
                    displayName,
                    emoji,
                    createdAt: new Date().toISOString(),
                },
            ];

        await query(
            `UPDATE love_doodles
             SET reactions = $3::jsonb, updated_at = NOW()
             WHERE id = $1 AND couple_room_id = $2`,
            [id, roomId, JSON.stringify(nextReactions)]
        );

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('doodle:reaction', {
                id,
                reactions: nextReactions,
                actorId: userId,
                actorName: displayName,
                emoji: remove ? null : emoji,
                removed: remove,
            });
            logger.info(`[Socket] Emitted doodle:reaction (${id}) to room:${roomId}`);
        }

        if (!remove) {
            (async () => {
                try {
                    const partner = await getPartner(userId, roomId);
                    if (partner && partner.fcm_token) {
                        await sendPushNotification({
                            token: partner.fcm_token,
                            title: `${emoji} ${displayName} thả cảm xúc vào bức vẽ của bạn!`,
                            body: 'Mở LOVE+ xem cảm xúc ngọt ngào từ người ấy nhé 💕',
                            data: {
                                type: 'DOODLE_REACTION',
                                doodleId: String(id),
                                emoji: String(emoji),
                                senderName: String(displayName),
                            },
                        });
                    }
                } catch (notifyErr) {
                    logger.warn(`[Doodle] Reaction push error: ${notifyErr.message}`);
                }
            })();
        }

        res.json({
            success: true,
            id,
            reactions: nextReactions,
        });
    } catch (err) {
        next(err);
    }
}

/**
 * POST /api/doodles/:id/pin
 * Toggle is_pinned flag on a doodle
 */
async function togglePinDoodle(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const displayName = req.dbUser.display_name || 'Người ấy';
        const { id } = req.params;

        const result = await query(
            `UPDATE love_doodles
             SET is_pinned = NOT COALESCE(is_pinned, FALSE), updated_at = NOW()
             WHERE id = $1 AND couple_room_id = $2
             RETURNING id, is_pinned`,
            [id, roomId]
        );
        if (!result.rows.length) {
            return res.status(404).json({ error: 'Doodle not found' });
        }

        const isPinned = Boolean(result.rows[0].is_pinned);

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('doodle:pinned', {
                id,
                isPinned,
                actorId: userId,
                actorName: displayName,
            });
            logger.info(`[Socket] Emitted doodle:pinned (${id}, isPinned=${isPinned}) to room:${roomId}`);
        }

        res.json({
            success: true,
            id,
            isPinned,
        });
    } catch (err) {
        next(err);
    }
}

/**
 * POST /api/doodles/invite-live
 * Invite partner to join the live co-draw canvas right now
 */
async function inviteLiveDoodle(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const senderId = req.dbUser.id;
        const senderName = req.dbUser.display_name || 'Người ấy';

        const rawPaper = req.body?.paperStyle ?? req.body?.paper_style ?? '';
        const rawParentId = req.body?.parentDoodleId ?? req.body?.parent_doodle_id ?? '';
        const rawGameMode = req.body?.gameMode ?? req.body?.game_mode ?? '';

        const paperStyle =
            typeof rawPaper === 'string' && VALID_PAPER_STYLES.has(rawPaper.trim())
                ? rawPaper.trim()
                : '';
        const parentDoodleId =
            typeof rawParentId === 'string' && rawParentId.trim()
                ? rawParentId.trim().slice(0, 64)
                : '';
        const gameMode =
            typeof rawGameMode === 'string' && rawGameMode.trim()
                ? rawGameMode.trim().slice(0, 32)
                : 'free';

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${senderId}`).emit('doodle:live_invite', {
                senderId,
                senderName,
                userId: senderId,
                displayName: senderName,
                paperStyle: paperStyle || 'caroGrid',
                parentDoodleId: parentDoodleId || null,
                gameMode,
                invitedAt: new Date().toISOString(),
            });
            logger.info(`[Socket] Emitted doodle:live_invite to room:${roomId}`);
        }

        (async () => {
            try {
                const partner = await getPartner(senderId, roomId);
                if (partner && partner.fcm_token) {
                    await sendPushNotification({
                        token: partner.fcm_token,
                        title: `🎨 ${senderName} đang rủ bạn vào vẽ chung ngay bây giờ!`,
                        body: 'Chạm để mở bảng vẽ đôi trực tiếp cùng người ấy nhé 💕',
                        data: {
                            type: 'DOODLE_LIVE_INVITE',
                            senderName: String(senderName),
                            paperStyle: String(paperStyle || ''),
                            parentDoodleId: String(parentDoodleId || ''),
                            gameMode: String(gameMode || 'free'),
                        },
                    });
                }
            } catch (notifyErr) {
                logger.warn(`[Doodle] Invite-live push error: ${notifyErr.message}`);
            }
        })();

        res.json({
            success: true,
            invited: true,
            paperStyle: paperStyle || 'caroGrid',
            parentDoodleId: parentDoodleId || null,
            gameMode,
        });
    } catch (err) {
        next(err);
    }
}

/**
 * DELETE /api/doodles/:id
 * Remove a doodle belonging to the active couple room
 */
async function deleteDoodle(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const senderId = req.dbUser?.id;
        const { id } = req.params;
        const result = await query(
            'DELETE FROM love_doodles WHERE id = $1 AND couple_room_id = $2 RETURNING id',
            [id, roomId]
        );
        if (!result.rows.length) {
            return res.status(404).json({ error: 'Doodle not found' });
        }

        const io = getIO();
        if (io) {
            const target = senderId
                ? io.to(`room:${roomId}`).except(`user:${senderId}`)
                : io.to(`room:${roomId}`);
            target.emit('doodle:deleted', { id, roomId });
            logger.info(`[Socket] Emitted doodle:deleted (${id}) to room:${roomId}`);
        }

        res.json({ success: true, id });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    getLatestDoodle,
    getDoodleHistory,
    getDoodleById,
    createDoodle,
    revealSecretDoodle,
    reactToDoodle,
    togglePinDoodle,
    inviteLiveDoodle,
    deleteDoodle,
};
