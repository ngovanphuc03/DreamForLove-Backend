const { query } = require('../config/database');
const { getIO } = require('../socket/socket.handler');
const logger = require('../config/logger');
const { getPartner } = require('../services/partner.service');
const { sendPushNotification } = require('../config/firebase');

const VALID_PAPER_STYLES = new Set([
    'caroGrid',
    'parchment',
    'blushSakura',
    'darkNeon',
    'loveDots',
]);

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
 */
async function getDoodleHistory(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;

        const countResult = await query(
            'SELECT COUNT(*) FROM love_doodles WHERE couple_room_id = $1',
            [roomId]
        );
        const total = parseInt(countResult.rows[0].count) || 0;

        const result = await query(
            `SELECT id, couple_room_id, sender_id, sender_name, image_base64, is_chain, is_secret, parent_doodle_id, paper_style, created_at 
             FROM love_doodles 
             WHERE couple_room_id = $1 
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
        const { strokes_data, image_base64, is_chain, is_secret, parent_doodle_id, paper_style } = req.body;

        if (!strokes_data && !image_base64) {
            return res.status(400).json({ error: 'strokes_data or image_base64 is required' });
        }

        const MAX_STROKES = 600;
        const MAX_TOTAL_POINTS = 30000;
        const MAX_IMAGE_BASE64_CHARS = 2800000;

        if (typeof image_base64 === 'string' && image_base64.length > MAX_IMAGE_BASE64_CHARS) {
            return res.status(413).json({ error: 'Doodle image payload exceeds size limit' });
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
                return res.status(413).json({ error: 'Too many strokes in doodle' });
            }
            let totalPoints = 0;
            for (const s of parsedStrokes) {
                if (s && Array.isArray(s.points)) {
                    totalPoints += s.points.length;
                    if (totalPoints > MAX_TOTAL_POINTS) {
                        return res.status(413).json({ error: 'Doodle stroke data exceeds point limit' });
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
             (couple_room_id, sender_id, sender_name, strokes_data, image_base64, is_chain, is_secret, parent_doodle_id, paper_style, created_at, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, NOW(), NOW())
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
            ]
        );

        const newDoodle = result.rows[0];

        // 1. Broadcast real-time Socket event to couple room
        const io = getIO();
        if (io) {
            const eventName = is_chain ? 'doodle:chain_update' : 'doodle:new';
            io.to(`room:${roomId}`).except(`user:${senderId}`).emit(eventName, {
                doodle: newDoodle,
                senderId,
                senderName,
            });
            logger.info(`[Socket] Emitted ${eventName} to room:${roomId}`);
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
                            doodleId: newDoodle.id,
                            roomId,
                            senderName,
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
    deleteDoodle,
};
