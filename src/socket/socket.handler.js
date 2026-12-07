const { verifyIdToken, sendPushNotification } = require('../config/firebase');
const { query } = require('../config/database');
const logger = require('../config/logger');

/// Map of userId → Set of socket IDs (a user can have multiple sockets)
const onlineUsers = new Map();
const socketMeta = new Map(); // socketId -> { userId, coupleRoomId, displayName }
const pingRateTracker = new Map();

const PING_RATE_WINDOW_MS = 60 * 1000;
const PING_RATE_MAX_PER_WINDOW = 10;

/// Singleton io instance for use by controllers (e.g. mood.controller.js)
let ioInstance = null;

/// Returns the active Socket.io server instance (or null before init)
function getIO() {
    return ioInstance;
}

function registerPingAndCheckLimit(userId) {
    const now = Date.now();
    const existing = pingRateTracker.get(userId);

    if (!existing || now - existing.windowStart >= PING_RATE_WINDOW_MS) {
        pingRateTracker.set(userId, { windowStart: now, count: 1 });
        return true;
    }

    existing.count += 1;
    return existing.count <= PING_RATE_MAX_PER_WINDOW;
}

/**
 * Register and configure Socket.io on the given `io` instance.
 * Called once from app.js after the HTTP server is created.
 */
function initSocket(io) {
    ioInstance = io;
    // ── Authentication middleware ─────────────────────────────────────────────
    io.use(async (socket, next) => {
        try {
            const token = socket.handshake.auth?.token;
            if (!token) return next(new Error('AUTH_MISSING'));

            const decoded = await verifyIdToken(token);
            socket.firebaseUid = decoded.uid;

            // Fetch DB user + active couple room (users has no couple_room_id)
            const result = await query(
                `SELECT u.id, u.display_name, cr.id AS couple_room_id
                 FROM users u
                 LEFT JOIN couple_rooms cr
                   ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                   AND cr.status = 'active'
                 WHERE u.firebase_uid = $1
                 LIMIT 1`,
                [decoded.uid]
            );
            if (!result.rows.length) return next(new Error('USER_NOT_FOUND'));

            socket.dbUser = result.rows[0];
            socket.coupleRoomId = result.rows[0].couple_room_id ?? null;
            next();
        } catch {
            next(new Error('AUTH_INVALID'));
        }
    });

    // ── Connection handler ────────────────────────────────────────────────────
    io.on('connection', (socket) => {
        const userId = socket.dbUser.id;
        logger.info(`[Socket] User connected: ${userId} (${socket.id})`);

        socketMeta.set(socket.id, {
            userId,
            coupleRoomId: socket.coupleRoomId || null,
            displayName: socket.dbUser.display_name,
        });

        // Track online presence
        if (!onlineUsers.has(userId)) onlineUsers.set(userId, new Set());
        onlineUsers.get(userId).add(socket.id);

        // Personal room so controllers can target / exclude this user
        socket.join(`user:${userId}`);

        // Join couple room channel if user is already paired
        if (socket.coupleRoomId) {
            socket.join(`room:${socket.coupleRoomId}`);
            logger.info(`[Socket] User ${userId} joined room ${socket.coupleRoomId}`);
            // Notify partner that this user just came online
            socket.to(`room:${socket.coupleRoomId}`).emit('partner:online', {
                userId,
                displayName: socket.dbUser.display_name,
            });
        }

        // ── Event: client requests to join a room (after pairing completes) ─────
        socket.on('room:join', async (payload = {}) => {
            try {
                const { coupleRoomId } = payload || {};
                if (!coupleRoomId) {
                    return socket.emit('error', { message: 'coupleRoomId is required' });
                }
                // Verify this user belongs to that room
                const result = await query(
                    `SELECT 1 FROM couple_rooms
           WHERE id = $1
             AND (user_a_id = $2 OR user_b_id = $2)
             AND status = 'active'`,
                    [coupleRoomId, userId]
                );
                if (!result.rows.length) {
                    return socket.emit('error', { message: 'Not authorised for this room' });
                }
                if (socket.coupleRoomId && socket.coupleRoomId !== coupleRoomId) {
                    socket.leave(`room:${socket.coupleRoomId}`);
                }
                socket.coupleRoomId = coupleRoomId;
                socket.join(`room:${coupleRoomId}`);
                socketMeta.set(socket.id, {
                    userId,
                    coupleRoomId,
                    displayName: socket.dbUser.display_name,
                });
                logger.info(`[Socket] User ${userId} dynamically joined room ${coupleRoomId}`);
                socket.to(`room:${coupleRoomId}`).emit('partner:online', {
                    userId,
                    displayName: socket.dbUser.display_name,
                });
            } catch (err) {
                logger.error(`[Socket] room:join error: ${err.message}`);
            }
        });

        // ── Event: mood update (broadcast to partner) ────────────────────────────
        // The REST controller already persists the mood; the socket event is for
        // real-time delivery. The REST call also emits this for offline-safe FCM,
        // but if the client is online it can emit directly too.
        socket.on('mood:update', async (payload = {}) => {
            const { moodType } = payload || {};
            if (!socket.coupleRoomId) {
                return socket.emit('error', { message: 'Not in a couple room' });
            }
            const VALID_MOODS = ['happy', 'sad', 'miss', 'angry', 'love'];
            if (!VALID_MOODS.includes(moodType)) {
                return socket.emit('error', { message: 'Invalid mood type' });
            }
            // Broadcast to the room (partner picks this up)
            socket.to(`room:${socket.coupleRoomId}`).emit('mood:updated', {
                userId,
                displayName: socket.dbUser.display_name,
                moodType,
                updatedAt: new Date().toISOString(),
            });
        });

        // ── Event: wishlist item added/updated/deleted (live sync) ───────────────
        socket.on('wishlist:changed', (payload = {}) => {
            const { action, item } = payload || {};
            if (!socket.coupleRoomId) return;
            socket.to(`room:${socket.coupleRoomId}`).emit('wishlist:sync', { action, item });
        });

        // ── Event: food list changed ─────────────────────────────────────────────
        socket.on('food:changed', (payload = {}) => {
            const { action, item } = payload || {};
            if (!socket.coupleRoomId) return;
            socket.to(`room:${socket.coupleRoomId}`).emit('food:sync', { action, item });
        });

        // ── Event: live doodle paper selection sync between partners ─────────────
        socket.on('doodle:paper_changed', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const paperStyle = typeof payload?.paperStyle === 'string'
                ? payload.paperStyle.trim()
                : '';
            const VALID_PAPERS = ['caroGrid', 'parchment', 'blushSakura', 'darkNeon', 'loveDots'];
            if (!VALID_PAPERS.includes(paperStyle)) return;
            socket.to(`room:${socket.coupleRoomId}`).emit('doodle:paper_changed', {
                userId,
                displayName: socket.dbUser.display_name || 'Người ấy',
                paperStyle,
                updatedAt: new Date().toISOString(),
            });
        });

        // ── Events: Real-time Live Co-Draw Room (Presence, Cursor, Strokes, Undo, Clear) ──
        socket.on('doodle:live_join', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const paperStyle = typeof payload?.paperStyle === 'string' ? payload.paperStyle.trim() : undefined;
            socket.to(`room:${socket.coupleRoomId}`).emit('doodle:live_join', {
                userId,
                displayName: socket.dbUser.display_name || 'Người ấy',
                ...(paperStyle ? { paperStyle } : {}),
                joinedAt: new Date().toISOString(),
            });
        });

        socket.on('doodle:live_leave', () => {
            if (!socket.coupleRoomId) return;
            socket.to(`room:${socket.coupleRoomId}`).emit('doodle:live_leave', {
                userId,
                displayName: socket.dbUser.display_name || 'Người ấy',
            });
        });

        socket.on('doodle:live_cursor', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const x = Number(payload?.x);
            const y = Number(payload?.y);
            const active = payload?.active !== false;
            if (active && (!Number.isFinite(x) || !Number.isFinite(y))) return;
            socket.to(`room:${socket.coupleRoomId}`).emit('doodle:live_cursor', {
                userId,
                displayName: socket.dbUser.display_name || 'Người ấy',
                x: active ? Math.max(0, Math.min(320, x)) : 0,
                y: active ? Math.max(0, Math.min(320, y)) : 0,
                colorValue: typeof payload?.colorValue === 'number' ? payload.colorValue : 0xFFFF2E6D,
                active,
            });
        });

        socket.on('doodle:live_stroke', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const rawStrokes = Array.isArray(payload?.strokes)
                ? payload.strokes.slice(0, 16)
                : (payload?.stroke && typeof payload.stroke === 'object' ? [payload.stroke] : []);
            if (!rawStrokes.length) return;
            socket.to(`room:${socket.coupleRoomId}`).emit('doodle:live_stroke', {
                userId,
                displayName: socket.dbUser.display_name || 'Người ấy',
                strokes: rawStrokes,
            });
        });

        socket.on('doodle:live_undo', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const groupId = typeof payload?.groupId === 'string' ? payload.groupId.slice(0, 64) : null;
            socket.to(`room:${socket.coupleRoomId}`).emit('doodle:live_undo', {
                userId,
                ...(groupId ? { groupId } : {}),
            });
        });

        socket.on('doodle:live_clear', () => {
            if (!socket.coupleRoomId) return;
            socket.to(`room:${socket.coupleRoomId}`).emit('doodle:live_clear', {
                userId,
            });
        });

        // ── Event: food proposal / invitation ────────────────────────────────────
        socket.on('food:propose', async (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const senderName = socket.dbUser.display_name || 'Người ấy';
            const { foodName, emoji, category, location } = payload;

            // Broadcast to partner in room
            socket.to(`room:${socket.coupleRoomId}`).emit('food:proposed', {
                senderId: userId,
                senderName,
                foodName: foodName || 'Món ngon',
                emoji: emoji || '🍲',
                category: category || '',
                location: location || '',
                proposedAt: new Date().toISOString(),
            });

            // If partner is offline, send FCM push notification
            try {
                const partnerRes = await query(
                    `SELECT u.id, u.fcm_token
                     FROM users u
                     JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                     WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active'
                     LIMIT 1`,
                    [socket.coupleRoomId, userId]
                );
                if (partnerRes.rows.length) {
                    const partner = partnerRes.rows[0];
                    if (partner.fcm_token) {
                        const title = `${emoji || '🍜'} Kèo ăn uống từ ${senderName}!`;
                        const body = `${senderName} rủ bạn đi ăn ${foodName || 'món này'}. Vào duyệt liền nhé 💕`;
                        await sendPushNotification({
                            token: partner.fcm_token,
                            title,
                            body,
                            data: {
                                type: 'FOOD_PROPOSE',
                                foodName: String(foodName || ''),
                                emoji: String(emoji || '🍲'),
                                senderName: String(senderName),
                            },
                        });
                    }
                }
            } catch (err) {
                logger.error(`[Socket] food:propose FCM error: ${err.message}`);
            }
        });

        // ── Event: food proposal response ────────────────────────────────────────
        socket.on('food:response', async (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const responderName = socket.dbUser.display_name || 'Người ấy';
            const { foodName, emoji, accepted } = payload;

            // Broadcast response to room
            socket.to(`room:${socket.coupleRoomId}`).emit('food:responded', {
                responderId: userId,
                responderName,
                foodName: foodName || 'Món ăn',
                emoji: emoji || '🍲',
                accepted: Boolean(accepted),
                respondedAt: new Date().toISOString(),
            });
        });

        // ── Event: period SOS alert ──────────────────────────────────────────────
        socket.on('period:sos', async (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const senderName = socket.dbUser.display_name || 'Bé cưng';
            const { note = 'Em đau bụng và mệt quá, cần được ôm...', symptom = 'cramps' } = payload;

            socket.to(`room:${socket.coupleRoomId}`).emit('period:sos', {
                senderId: userId,
                senderName,
                symptom,
                note,
                sentAt: new Date().toISOString(),
            });

            try {
                const partnerRes = await query(
                    `SELECT u.id, u.fcm_token
                     FROM users u
                     JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                     WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active'
                     LIMIT 1`,
                    [socket.coupleRoomId, userId]
                );
                if (partnerRes.rows.length) {
                    const partner = partnerRes.rows[0];
                    if (partner.fcm_token) {
                        await sendPushNotification({
                            token: partner.fcm_token,
                            title: `🍓 ${senderName} cần bạn dỗ dành nè!`,
                            body: note,
                            data: {
                                type: 'PERIOD_SOS',
                                symptom: String(symptom),
                                senderName: String(senderName),
                            },
                        });
                    }
                }
            } catch (err) {
                logger.error(`[Socket] period:sos FCM error: ${err.message}`);
            }
        });

        // ── Event: trip heading out notification ────────────────────────────────
        socket.on('trip:heading_out', async (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const senderName = socket.dbUser.display_name || 'Người ấy';
            const { placeTitle = 'điểm hẹn', destination = '', travelMode = 'Xe máy', emoji = '🛵' } = payload;

            // 1. Broadcast realtime to room
            socket.to(`room:${socket.coupleRoomId}`).emit('trip:heading_out', {
                senderId: userId,
                senderName,
                placeTitle,
                destination,
                travelMode,
                emoji,
                headingOutAt: new Date().toISOString(),
            });

            // 2. Fallback push notification if partner is offline
            try {
                const partnerRes = await query(
                    `SELECT u.id, u.fcm_token
                     FROM users u
                     JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                     WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active'
                     LIMIT 1`,
                    [socket.coupleRoomId, userId]
                );
                if (partnerRes.rows.length) {
                    const partner = partnerRes.rows[0];
                    if (partner.fcm_token) {
                        const title = `${emoji} ${senderName} đang xuất phát!`;
                        const body = `Đang tới ${placeTitle} bằng ${travelMode}. Chuẩn bị gặp nhau nhé 💕`;
                        await sendPushNotification({
                            token: partner.fcm_token,
                            title,
                            body,
                            data: {
                                type: 'TRIP_HEADING_OUT',
                                senderName: String(senderName),
                                placeTitle: String(placeTitle),
                                destination: String(destination),
                                travelMode: String(travelMode),
                                emoji: String(emoji),
                            },
                        });
                    }
                }
            } catch (err) {
                logger.error(`[Socket] trip:heading_out FCM error: ${err.message}`);
            }
        });

        // ── Event: request partner presence snapshot ───────────────────────────
        socket.on('partner:presence:request', async () => {
            try {
                if (!socket.coupleRoomId) {
                    return socket.emit('partner:presence', {
                        online: false,
                        reason: 'no_room',
                    });
                }

                const partnerResult = await query(
                    `SELECT u.id, u.display_name
                     FROM couple_rooms cr
                     JOIN users u ON (
                       (cr.user_a_id = $1 AND cr.user_b_id = u.id) OR
                       (cr.user_b_id = $1 AND cr.user_a_id = u.id)
                     )
                     WHERE cr.id = $2 AND cr.status = 'active'
                     LIMIT 1`,
                    [userId, socket.coupleRoomId]
                );

                const partner = partnerResult.rows[0];
                if (!partner) {
                    return socket.emit('partner:presence', {
                        online: false,
                        reason: 'partner_not_found',
                    });
                }

                socket.emit('partner:presence', {
                    online: isUserOnline(partner.id),
                    userId: partner.id,
                    displayName: partner.display_name,
                });
            } catch (err) {
                logger.error(`[Socket] partner:presence:request error: ${err.message}`);
            }
        });

        // ── Event: typing / heartbeat ping ──────────────────────────────────────
        socket.on('ping:partner', async (data) => {
            // Auto-recover coupleRoomId if user paired after socket connected or reconnected
            if (!socket.coupleRoomId) {
                try {
                    const roomLookup = await query(
                        `SELECT id FROM couple_rooms
                         WHERE status = 'active'
                           AND (user_a_id = $1 OR user_b_id = $1)
                         LIMIT 1`,
                        [userId]
                    );
                    if (roomLookup.rows.length) {
                        socket.coupleRoomId = roomLookup.rows[0].id;
                        socket.join(`room:${socket.coupleRoomId}`);
                        socketMeta.set(socket.id, {
                            userId,
                            coupleRoomId: socket.coupleRoomId,
                            displayName: socket.dbUser.display_name,
                        });
                        logger.info(`[Socket] ping:partner auto-recovered room ${socket.coupleRoomId} for ${userId}`);
                    }
                } catch (err) {
                    logger.error(`[Socket] ping:partner room recovery error: ${err.message}`);
                }
            }

            if (!socket.coupleRoomId) {
                logger.warn(`[Socket] ping:partner from ${userId} ignored – no coupleRoomId`);
                socket.emit('ping:sent', { delivered: false, reason: 'no_room' });
                return;
            }

            if (!registerPingAndCheckLimit(userId)) {
                socket.emit('ping:sent', {
                    delivered: false,
                    reason: 'rate_limited',
                    message: 'Bạn gửi rung tim quá nhanh, thử lại sau 1 phút nhé 💕',
                });
                return;
            }

            // Validate room is still active and this user is still a member.
            try {
                const activeRoom = await query(
                    `SELECT 1 FROM couple_rooms
                     WHERE id = $1
                       AND status = 'active'
                       AND (user_a_id = $2 OR user_b_id = $2)
                     LIMIT 1`,
                    [socket.coupleRoomId, userId]
                );
                if (!activeRoom.rows.length) {
                    logger.warn(`[Socket] ping:partner from ${userId} ignored – inactive/unauthorized room ${socket.coupleRoomId}`);
                    socket.leave(`room:${socket.coupleRoomId}`);
                    socket.coupleRoomId = null;
                    socket.emit('ping:sent', { delivered: false, reason: 'inactive_room' });
                    return;
                }
            } catch (err) {
                logger.error(`[Socket] ping:partner room validation error: ${err.message}`);
                socket.emit('ping:sent', { delivered: false, reason: 'room_validation_failed' });
                return;
            }

            logger.info(`[Socket] ping:partner from ${userId} in room ${socket.coupleRoomId}`);

            let partnerId = null;
            let partnerFcmToken = null;
            let partnerDisplayName = null;

            try {
                // Find the OTHER user in this couple room.
                const partnerResult = await query(
                    `SELECT u.id, u.fcm_token, u.display_name
                     FROM couple_rooms cr
                     JOIN users u ON (
                       (cr.user_a_id = $1 AND cr.user_b_id = u.id) OR
                       (cr.user_b_id = $1 AND cr.user_a_id = u.id)
                     )
                     WHERE cr.id = $2 AND cr.status = 'active'
                     LIMIT 1`,
                    [userId, socket.coupleRoomId]
                );

                const partner = partnerResult.rows[0];
                if (!partner?.id) {
                    socket.emit('ping:sent', { delivered: false, reason: 'partner_not_found' });
                    return;
                }

                partnerId = partner.id;
                partnerFcmToken = partner.fcm_token || null;
                partnerDisplayName = partner.display_name || null;
            } catch (err) {
                logger.error(`[Socket] ping:partner partner lookup error: ${err.message}`);
                socket.emit('ping:sent', { delivered: false, reason: 'partner_lookup_failed' });
                return;
            }

            const partnerOnline = isUserOnline(partnerId);
            const allowedPingTypes = ['heartbeat', 'hug', 'cardiac_surge', 'reaction'];
            const rawPingType = (data && typeof data.type === 'string') ? data.type : 'heartbeat';
            const pingType = allowedPingTypes.includes(rawPingType) ? rawPingType : 'heartbeat';
            const reactionEmoji = (data && typeof data.emoji === 'string') ? data.emoji.trim().slice(0, 12) : null;

            // 1. Emit directly to partner user room (robust even if partner has not joined room:<id>)
            io.to(`user:${partnerId}`).emit('partner:ping', {
                userId,
                displayName: socket.dbUser.display_name,
                type: pingType,
                ...(reactionEmoji ? { emoji: reactionEmoji } : {}),
            });

            // 2. Acknowledge back to sender immediately (do not wait for FCM)
            const initialPushReason = partnerFcmToken ? 'queued' : 'missing_fcm_token';
            socket.emit('ping:sent', {
                delivered: true,
                pushSent: false,
                pushReason: initialPushReason,
                partnerOnline,
                partnerId,
                type: pingType,
            });

            // 3. Push notification for when partner app is backgrounded / killed
            // Run in background to avoid delaying socket ack.
            if (partnerFcmToken) {
                (async () => {
                    try {
                        logger.info(`[Socket] Partner (${partnerDisplayName || partnerId}) FCM token: found`);
                        let pushTitle = `${socket.dbUser.display_name} nhớ bạn 💕`;
                        let pushBody = 'Chạm vào để xem rung tim!';
                        let pushDataType = 'HEARTBEAT_PING';

                        if (pingType === 'hug') {
                            pushTitle = `${socket.dbUser.display_name} gửi một cái ôm ấm áp 🤗`;
                            pushBody = 'Một cái ôm siết chặt tràn đầy yêu thương từ người ấy 💕';
                            pushDataType = 'WARM_HUG';
                        } else if (pingType === 'cardiac_surge') {
                            pushTitle = `💓 ${socket.dbUser.display_name} gửi sóng nhịp tim cực mạnh!`;
                            pushBody = 'Trái tim người ấy đang đập loạn nhịp vì bạn đó ✨';
                            pushDataType = 'CARDIAC_SURGE';
                        } else if (pingType === 'reaction') {
                            pushTitle = `${reactionEmoji || '✨'} ${socket.dbUser.display_name} thả cảm xúc cho bạn`;
                            pushBody = 'Mở LOVE+ xem cảm xúc ngọt ngào từ người ấy nhé 💕';
                            pushDataType = 'PARTNER_REACTION';
                        }

                        const sent = await sendPushNotification({
                            token: partnerFcmToken,
                            title: pushTitle,
                            body: pushBody,
                            data: {
                                type: pushDataType,
                                displayName: socket.dbUser.display_name || 'Người ấy',
                                senderName: socket.dbUser.display_name || 'Người ấy',
                                ...(reactionEmoji ? { emoji: reactionEmoji } : {}),
                            },
                        });

                        socket.emit('ping:sent:update', {
                            delivered: true,
                            pushSent: sent,
                            pushReason: sent ? 'sent' : 'push_send_failed',
                            partnerOnline,
                            partnerId,
                            type: pingType,
                        });

                        if (sent) {
                            logger.info(`[Socket] Push sent to partner of user ${userId}`);
                        } else {
                            logger.warn(`[Socket] Push failed to partner of user ${userId}`);
                        }
                    } catch (err) {
                        logger.error(`[Socket] ping:partner push error: ${err.message}`);
                        socket.emit('ping:sent:update', {
                            delivered: true,
                            pushSent: false,
                            pushReason: 'push_error',
                            partnerOnline,
                            partnerId,
                        });
                    }
                })();
            } else {
                logger.info(`[Socket] Partner (${partnerDisplayName || partnerId}) FCM token: NOT FOUND`);
            }
        });

        // ── Disconnect ───────────────────────────────────────────────────────────
        socket.on('disconnect', () => {
            logger.info(`[Socket] User disconnected: ${userId} (${socket.id})`);
            socketMeta.delete(socket.id);
            const sockets = onlineUsers.get(userId);
            if (sockets) {
                sockets.delete(socket.id);
                if (sockets.size === 0) {
                    onlineUsers.delete(userId);
                    // Notify partner this user went offline
                    if (socket.coupleRoomId) {
                        io.to(`room:${socket.coupleRoomId}`).emit('partner:offline', {
                            userId,
                            displayName: socket.dbUser.display_name,
                        });
                    }
                }
            }
        });
    });
}

/// Check if a userId is currently online
function isUserOnline(userId) {
    return onlineUsers.has(userId) && onlineUsers.get(userId).size > 0;
}

// ── Zombie Connection Cleanup ─────────────────────────────────────────────
setInterval(() => {
    if (!ioInstance) return;
    let cleaned = 0;
    const now = Date.now();
    for (const [userId, sockets] of onlineUsers.entries()) {
        let removedMeta = null;
        for (const socketId of sockets) {
            // Check if socket actually exists in the IO instance
            if (!ioInstance.sockets.sockets.has(socketId)) {
                removedMeta = socketMeta.get(socketId) || removedMeta;
                socketMeta.delete(socketId);
                sockets.delete(socketId);
                cleaned++;
            }
        }
        if (sockets.size === 0) {
            onlineUsers.delete(userId);
            if (removedMeta?.coupleRoomId) {
                ioInstance.to(`room:${removedMeta.coupleRoomId}`).emit('partner:offline', {
                    userId,
                    displayName: removedMeta.displayName,
                });
            }
        }
    }

    for (const [userId, stat] of pingRateTracker.entries()) {
        if (now - stat.windowStart >= PING_RATE_WINDOW_MS * 2) {
            pingRateTracker.delete(userId);
        }
    }

    if (cleaned > 0) {
        logger.debug(`[Socket] Periodic Cleanup: Removed ${cleaned} zombie connections.`);
    }
}, 15000); // 15 seconds

module.exports = { initSocket, isUserOnline, getIO };
