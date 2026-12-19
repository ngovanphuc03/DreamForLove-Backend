const { verifyIdToken, sendPushNotification } = require('../config/firebase');
const { query } = require('../config/database');
const logger = require('../config/logger');

/// Map of userId → Set of socket IDs (a user can have multiple sockets)
const onlineUsers = new Map();
const socketMeta = new Map(); // socketId -> { userId, coupleRoomId, displayName }
const pingRateTracker = new Map();

/// Stateful Live Co-Draw Rooms:
/// roomId -> {
///   participants: Map<socketId, { userId, displayName }>,
///   paperStyle: string,
///   parentDoodleId: string | null,
///   backgroundPhotoBase64: string | null,
///   gameMode: string | null,
///   gameMeta: object | null,
///   strokes: Array<object>,
///   seqCounter: number,
///   cleanupTimer: NodeJS.Timeout | null,
/// }
const liveDoodleRooms = new Map();

const VALID_DOODLE_PAPERS = ['caroGrid', 'parchment', 'blushSakura', 'darkNeon', 'loveDots'];
const VALID_LIVE_GAME_ACTIONS = new Set([
    'start_prompt',
    'start_guess',
    'guess_attempt',
    'reveal_guess',
    'start_mystery_half',
    'end_game',
]);
const MAX_LIVE_ROOM_STROKES = 1200;
const MAX_LIVE_STROKE_BATCH = 64;
const MAX_LIVE_CHUNK_POINTS = 120;
const MAX_LIVE_PHOTO_CHARS = 750000;
const LIVE_ROOM_GRACE_MS = 30 * 1000;

const PING_RATE_WINDOW_MS = 60 * 1000;
const PING_RATE_MAX_PER_WINDOW = 10;

/// Singleton io instance for use by controllers (e.g. mood.controller.js)
let ioInstance = null;

/// Returns the active Socket.io server instance (or null before init)
function getIO() {
    return ioInstance;
}

/// Normalize Vietnamese text for accent- & case-insensitive Draw & Guess matching
function normalizeVietnameseGuess(input) {
    if (typeof input !== 'string') return '';
    return input
        .trim()
        .toLowerCase()
        .replace(/đ/g, 'd')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/// Build masked placeholder string for Draw & Guess (e.g. "Trà sữa" -> "_ _ _   _ _ _")
function maskSecretWord(word) {
    if (typeof word !== 'string') return '';
    return word
        .trim()
        .normalize('NFC')
        .split(/\s+/)
        .filter(Boolean)
        .map((part) => Array.from(part).map(() => '_').join(' '))
        .join('   ');
}

/// Strip secretWord from Draw & Guess metadata for non-drawer users before reveal
function sanitizeGameMetaForUser(gameMode, gameMeta, targetUserId) {
    if (!gameMeta || typeof gameMeta !== 'object') return null;
    if (gameMode !== 'guess') return { ...gameMeta };
    const canSeeSecret =
        Boolean(gameMeta.revealed) ||
        Boolean(gameMeta.matched) ||
        (targetUserId && gameMeta.drawerId === targetUserId);
    if (canSeeSecret) {
        return { ...gameMeta };
    }
    const safeMeta = { ...gameMeta };
    delete safeMeta.secretWord;
    delete safeMeta.word;
    return safeMeta;
}

/// Deduplicated participant list (by userId) for snapshot/presence payloads
function getUniqueLiveParticipants(room) {
    if (!room) return [];
    const byUser = new Map();
    for (const p of room.participants.values()) {
        if (p?.userId && !byUser.has(p.userId)) {
            byUser.set(p.userId, {
                userId: p.userId,
                displayName: p.displayName || 'Người ấy',
            });
        }
    }
    return Array.from(byUser.values());
}

/// Get existing live doodle room or create a fresh one (cancelling pending grace cleanup)
function getOrCreateLiveDoodleRoom(roomId, initOpts = {}) {
    let room = liveDoodleRooms.get(roomId);
    if (room) {
        if (room.cleanupTimer) {
            clearTimeout(room.cleanupTimer);
            room.cleanupTimer = null;
        }
        return room;
    }
    room = {
        participants: new Map(),
        paperStyle: VALID_DOODLE_PAPERS.includes(initOpts.paperStyle) ? initOpts.paperStyle : 'caroGrid',
        parentDoodleId:
            typeof initOpts.parentDoodleId === 'string' && initOpts.parentDoodleId.trim()
                ? initOpts.parentDoodleId.trim().slice(0, 64)
                : null,
        backgroundPhotoBase64: null,
        gameMode:
            typeof initOpts.gameMode === 'string' && initOpts.gameMode.trim()
                ? initOpts.gameMode.trim().slice(0, 32)
                : null,
        gameMeta: null,
        strokes: [],
        seqCounter: 0,
        cleanupTimer: null,
    };
    liveDoodleRooms.set(roomId, room);
    return room;
}

/// Clear and remove a couple room's live doodle state (called when doodle is saved/committed)
function clearLiveDoodleRoom(roomId) {
    if (!roomId) return;
    const room = liveDoodleRooms.get(roomId);
    if (!room) return;
    if (room.cleanupTimer) {
        clearTimeout(room.cleanupTimer);
        room.cleanupTimer = null;
    }
    liveDoodleRooms.delete(roomId);
}

/// Remove a socket from a live doodle room, broadcast live_leave if user's last live socket left,
/// and schedule 30s grace cleanup when the room becomes empty. Returns true if socket was present.
function removeSocketFromLiveDoodleRoom(roomId, socketId, fallbackUserId = null, fallbackDisplayName = null) {
    if (!roomId) return false;
    const room = liveDoodleRooms.get(roomId);
    if (!room) return false;
    const participant = room.participants.get(socketId);
    if (!participant) return false;

    room.participants.delete(socketId);
    const leftUserId = participant.userId || fallbackUserId;
    const leftDisplayName = participant.displayName || fallbackDisplayName || 'Người ấy';

    let userStillInRoom = false;
    for (const p of room.participants.values()) {
        if (p.userId === leftUserId) {
            userStillInRoom = true;
            break;
        }
    }

    if (!userStillInRoom && leftUserId && ioInstance) {
        ioInstance.to(`room:${roomId}`).except(`user:${leftUserId}`).emit('doodle:live_leave', {
            userId: leftUserId,
            displayName: leftDisplayName,
        });
    }

    if (room.participants.size === 0) {
        if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
        room.cleanupTimer = setTimeout(() => {
            const current = liveDoodleRooms.get(roomId);
            if (current && current.participants.size === 0) {
                liveDoodleRooms.delete(roomId);
                logger.debug(`[Socket] Cleaned up idle live doodle room: ${roomId}`);
            }
        }, LIVE_ROOM_GRACE_MS);
        if (typeof room.cleanupTimer.unref === 'function') {
            room.cleanupTimer.unref();
        }
    }

    return true;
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
                    removeSocketFromLiveDoodleRoom(
                        socket.coupleRoomId,
                        socket.id,
                        userId,
                        socket.dbUser.display_name
                    );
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
            const VALID_MOODS = ['happy', 'sad', 'miss', 'angry', 'love', 'pout', 'tired', 'hungry', 'sleepy', 'anxious'];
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
            if (!VALID_DOODLE_PAPERS.includes(paperStyle)) return;
            const liveRoom = liveDoodleRooms.get(socket.coupleRoomId);
            if (liveRoom) {
                liveRoom.paperStyle = paperStyle;
            }
            socket.to(`room:${socket.coupleRoomId}`).emit('doodle:paper_changed', {
                userId,
                displayName: socket.dbUser.display_name || 'Người ấy',
                paperStyle,
                updatedAt: new Date().toISOString(),
            });
        });

        // ── Events: Stateful Real-time Live Co-Draw Room ─────────────────────────
        socket.on('doodle:live_join', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const roomId = socket.coupleRoomId;
            const displayName = socket.dbUser.display_name || 'Người ấy';
            const reqPaperStyle =
                typeof payload?.paperStyle === 'string' ? payload.paperStyle.trim() : '';
            const reqParentDoodleId =
                typeof payload?.parentDoodleId === 'string' && payload.parentDoodleId.trim()
                    ? payload.parentDoodleId.trim().slice(0, 64)
                    : null;
            const reqGameMode =
                typeof payload?.gameMode === 'string' && payload.gameMode.trim()
                    ? payload.gameMode.trim().slice(0, 32)
                    : null;

            const room = getOrCreateLiveDoodleRoom(roomId, {
                paperStyle: reqPaperStyle,
                parentDoodleId: reqParentDoodleId,
                gameMode: reqGameMode,
            });

            const hasActiveState =
                room.participants.size > 0 ||
                room.strokes.length > 0 ||
                Boolean(room.backgroundPhotoBase64) ||
                Boolean(room.gameMode && room.gameMode !== 'free');

            if (!hasActiveState) {
                if (VALID_DOODLE_PAPERS.includes(reqPaperStyle)) {
                    room.paperStyle = reqPaperStyle;
                }
                if (payload && Object.prototype.hasOwnProperty.call(payload, 'parentDoodleId')) {
                    room.parentDoodleId = reqParentDoodleId;
                }
                if (payload && Object.prototype.hasOwnProperty.call(payload, 'gameMode')) {
                    room.gameMode = reqGameMode;
                }
            }

            room.participants.set(socket.id, { userId, displayName });
            const participants = getUniqueLiveParticipants(room);

            // Notify partner that this user joined the live canvas
            socket.to(`room:${roomId}`).emit('doodle:live_join', {
                userId,
                displayName,
                paperStyle: room.paperStyle,
                parentDoodleId: room.parentDoodleId,
                gameMode: room.gameMode,
                participantsCount: participants.length,
                joinedAt: new Date().toISOString(),
            });

            // Immediately deliver full room snapshot to the joining socket (late-join sync)
            socket.emit('doodle:live_snapshot', {
                participants,
                participantsCount: participants.length,
                paperStyle: room.paperStyle,
                parentDoodleId: room.parentDoodleId,
                backgroundPhotoBase64: room.backgroundPhotoBase64,
                gameMode: room.gameMode,
                gameMeta: sanitizeGameMetaForUser(room.gameMode, room.gameMeta, userId),
                strokes: room.strokes,
                seqCounter: room.seqCounter,
            });
        });

        socket.on('doodle:live_presence_request', () => {
            if (!socket.coupleRoomId) {
                return socket.emit('doodle:live_presence', {
                    partnerInLiveCanvas: false,
                    partnerLiveName: null,
                    paperStyle: null,
                    parentDoodleId: null,
                    gameMode: null,
                });
            }
            const room = liveDoodleRooms.get(socket.coupleRoomId);
            let partner = null;
            if (room) {
                for (const p of room.participants.values()) {
                    if (p.userId !== userId) {
                        partner = p;
                        break;
                    }
                }
            }
            socket.emit('doodle:live_presence', {
                partnerInLiveCanvas: Boolean(partner),
                partnerLiveName: partner ? partner.displayName : null,
                paperStyle: room ? room.paperStyle : null,
                parentDoodleId: room ? room.parentDoodleId : null,
                gameMode: room ? room.gameMode : null,
            });
        });

        socket.on('doodle:live_leave', () => {
            if (!socket.coupleRoomId) return;
            const displayName = socket.dbUser.display_name || 'Người ấy';
            const wasTracked = removeSocketFromLiveDoodleRoom(
                socket.coupleRoomId,
                socket.id,
                userId,
                displayName
            );
            if (!wasTracked) {
                // Fallback emit in case room state was already cleared (e.g. right after commit)
                socket.to(`room:${socket.coupleRoomId}`).emit('doodle:live_leave', {
                    userId,
                    displayName,
                });
            }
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

        socket.on('doodle:live_stroke_chunk', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            if (!Array.isArray(payload?.points) || payload.points.length === 0) return;

            const points = payload.points
                .slice(0, MAX_LIVE_CHUNK_POINTS)
                .filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
                .map((p) => ({
                    x: Math.max(-1000, Math.min(1000, Number(p.x))),
                    y: Math.max(-1000, Math.min(1000, Number(p.y))),
                    t: Number.isFinite(Number(p.t)) ? Number(p.t) : 0,
                }));
            if (!points.length) return;

            const strokeId =
                typeof payload?.strokeId === 'string' ? payload.strokeId.trim().slice(0, 80) : '';
            const colorValue =
                typeof payload?.colorValue === 'number' ? payload.colorValue : 0xFFFF2E6D;
            const rawWidth = Number(payload?.strokeWidth);
            const strokeWidth = Number.isFinite(rawWidth)
                ? Math.max(0.5, Math.min(64, rawWidth))
                : 4.0;
            const brushType =
                typeof payload?.brushType === 'string' && payload.brushType.trim()
                    ? payload.brushType.trim().slice(0, 24)
                    : 'fine';

            socket.to(`room:${socket.coupleRoomId}`).emit('doodle:live_stroke_chunk', {
                userId,
                displayName: socket.dbUser.display_name || 'Người ấy',
                strokeId,
                points,
                colorValue,
                strokeWidth,
                brushType,
                isEraser: Boolean(payload?.isEraser),
                mirrorMode: Boolean(payload?.mirrorMode),
            });
        });

        socket.on('doodle:live_stroke', (payload = {}, ack) => {
            if (!socket.coupleRoomId) return;
            const roomId = socket.coupleRoomId;
            const displayName = socket.dbUser.display_name || 'Người ấy';
            const rawStrokes = Array.isArray(payload?.strokes)
                ? payload.strokes.slice(0, MAX_LIVE_STROKE_BATCH)
                : (payload?.stroke && typeof payload.stroke === 'object' ? [payload.stroke] : []);
            if (!rawStrokes.length) return;

            const room = getOrCreateLiveDoodleRoom(roomId);
            if (!room.participants.has(socket.id)) {
                room.participants.set(socket.id, { userId, displayName });
            }

            const existingIds = new Set();
            for (const s of room.strokes) {
                if (s && typeof s.strokeId === 'string' && s.strokeId.length > 0) {
                    existingIds.add(s.strokeId);
                }
            }

            const acceptedStrokes = [];
            for (const item of rawStrokes) {
                if (!item || typeof item !== 'object') continue;
                const strokeId =
                    typeof item.strokeId === 'string' && item.strokeId.trim()
                        ? item.strokeId.trim().slice(0, 80)
                        : null;
                if (strokeId && existingIds.has(strokeId)) {
                    continue;
                }
                room.seqCounter += 1;
                const normalizedStroke = {
                    ...item,
                    ...(strokeId ? { strokeId } : {}),
                    seq: room.seqCounter,
                    authorId: item.authorId || userId,
                    authorName: item.authorName || displayName,
                };
                if (strokeId) {
                    existingIds.add(strokeId);
                }
                room.strokes.push(normalizedStroke);
                acceptedStrokes.push(normalizedStroke);
            }

            if (room.strokes.length > MAX_LIVE_ROOM_STROKES) {
                room.strokes = room.strokes.slice(room.strokes.length - MAX_LIVE_ROOM_STROKES);
            }

            if (!acceptedStrokes.length) {
                if (typeof ack === 'function') {
                    ack({ ok: true, seqCounter: room.seqCounter, assigned: [] });
                }
                return;
            }

            socket.to(`room:${roomId}`).emit('doodle:live_stroke', {
                userId,
                displayName,
                strokes: acceptedStrokes,
                seqCounter: room.seqCounter,
            });

            const assigned = acceptedStrokes.map((s) => ({
                strokeId: s.strokeId || null,
                groupId: s.groupId || null,
                seq: s.seq,
            }));

            socket.emit('doodle:live_stroke_ack', {
                seqCounter: room.seqCounter,
                assigned,
            });

            if (typeof ack === 'function') {
                ack({ ok: true, seqCounter: room.seqCounter, assigned });
            }
        });

        socket.on('doodle:live_undo', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const roomId = socket.coupleRoomId;
            const displayName = socket.dbUser.display_name || 'Người ấy';
            const groupId =
                typeof payload?.groupId === 'string' && payload.groupId.trim()
                    ? payload.groupId.trim().slice(0, 64)
                    : null;

            const room = liveDoodleRooms.get(roomId);
            if (room && room.strokes.length > 0) {
                if (groupId) {
                    room.strokes = room.strokes.filter(
                        (s) => !(s && s.groupId === groupId && (!s.authorId || s.authorId === userId))
                    );
                } else {
                    let lastIdx = -1;
                    for (let i = room.strokes.length - 1; i >= 0; i--) {
                        if (room.strokes[i]?.authorId === userId) {
                            lastIdx = i;
                            break;
                        }
                    }
                    if (lastIdx >= 0) {
                        const targetGroup = room.strokes[lastIdx]?.groupId;
                        if (targetGroup) {
                            room.strokes = room.strokes.filter(
                                (s) => !(s && s.groupId === targetGroup && s.authorId === userId)
                            );
                        } else {
                            room.strokes.splice(lastIdx, 1);
                        }
                    }
                }
            }

            socket.to(`room:${roomId}`).emit('doodle:live_undo', {
                userId,
                displayName,
                ...(groupId ? { groupId } : {}),
            });
        });

        socket.on('doodle:live_clear', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const roomId = socket.coupleRoomId;
            const displayName = socket.dbUser.display_name || 'Người ấy';
            const scope = payload?.scope === 'all' ? 'all' : 'mine';

            const room = liveDoodleRooms.get(roomId);
            if (room) {
                if (scope === 'all') {
                    room.strokes = [];
                } else {
                    room.strokes = room.strokes.filter((s) => s?.authorId !== userId);
                }
            }

            socket.to(`room:${roomId}`).emit('doodle:live_clear', {
                userId,
                displayName,
                scope,
            });
        });

        socket.on('doodle:live_photo', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const roomId = socket.coupleRoomId;
            const displayName = socket.dbUser.display_name || 'Người ấy';
            const rawPhoto =
                payload && Object.prototype.hasOwnProperty.call(payload, 'backgroundPhotoBase64')
                    ? payload.backgroundPhotoBase64
                    : (payload?.photoBase64 ?? null);

            let normalizedPhoto = null;
            if (rawPhoto !== null && rawPhoto !== undefined && rawPhoto !== '') {
                if (typeof rawPhoto !== 'string') {
                    return socket.emit('error', {
                        message: 'backgroundPhotoBase64 must be a string or null',
                        code: 'INVALID_PHOTO',
                    });
                }
                if (rawPhoto.length > MAX_LIVE_PHOTO_CHARS) {
                    return socket.emit('error', {
                        message: 'Live doodle photo exceeds size limit',
                        code: 'PHOTO_TOO_LARGE',
                    });
                }
                normalizedPhoto = rawPhoto;
            }

            const room = getOrCreateLiveDoodleRoom(roomId);
            room.backgroundPhotoBase64 = normalizedPhoto;

            socket.to(`room:${roomId}`).emit('doodle:live_photo', {
                userId,
                displayName,
                backgroundPhotoBase64: normalizedPhoto,
            });
        });

        socket.on('doodle:live_cheer', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const emoji = typeof payload?.emoji === 'string' ? payload.emoji.trim() : '';
            if (!emoji || emoji.length > 12) return;
            socket.to(`room:${socket.coupleRoomId}`).emit('doodle:live_cheer', {
                userId,
                displayName: socket.dbUser.display_name || 'Người ấy',
                emoji,
                sentAt: new Date().toISOString(),
            });
        });

        socket.on('doodle:live_game', (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const roomId = socket.coupleRoomId;
            const displayName = socket.dbUser.display_name || 'Người ấy';
            const action = typeof payload?.action === 'string' ? payload.action.trim() : '';
            if (!VALID_LIVE_GAME_ACTIONS.has(action)) return;

            const room = getOrCreateLiveDoodleRoom(roomId);
            const nowIso = new Date().toISOString();

            if (action === 'start_prompt') {
                const rawPrompt = payload?.prompt ?? payload?.promptText ?? '';
                const promptText = typeof rawPrompt === 'string' ? rawPrompt.trim().slice(0, 200) : '';
                const rawDuration = Number(payload?.durationSec);
                const durationSec = Number.isFinite(rawDuration)
                    ? Math.max(10, Math.min(300, Math.round(rawDuration)))
                    : 60;
                const endsAt = new Date(Date.now() + durationSec * 1000).toISOString();

                room.gameMode = 'prompt';
                room.gameMeta = {
                    action: 'start_prompt',
                    prompt: promptText,
                    promptText,
                    durationSec,
                    startedAt: nowIso,
                    endsAt,
                    starterId: userId,
                    starterName: displayName,
                };

                io.to(`room:${roomId}`).emit('doodle:live_game', {
                    action: 'start_prompt',
                    gameMode: 'prompt',
                    userId,
                    displayName,
                    prompt: promptText,
                    durationSec,
                    startedAt: nowIso,
                    endsAt,
                    gameMeta: { ...room.gameMeta },
                });
                return;
            }

            if (action === 'start_guess') {
                const rawWord = payload?.secretWord ?? payload?.word ?? '';
                const secretWord = typeof rawWord === 'string' ? rawWord.trim().slice(0, 64) : '';
                if (!secretWord) return;
                const rawHint = payload?.hint ?? payload?.category ?? '';
                const hint = typeof rawHint === 'string' ? rawHint.trim().slice(0, 80) : '';
                const rawDuration = Number(payload?.durationSec);
                const durationSec = Number.isFinite(rawDuration)
                    ? Math.max(15, Math.min(180, Math.round(rawDuration)))
                    : 45;
                const endsAt = new Date(Date.now() + durationSec * 1000).toISOString();
                const maskedWord = maskSecretWord(secretWord);
                const wordLength = secretWord.normalize('NFC').replace(/\s+/g, '').length;

                room.gameMode = 'guess';
                room.gameMeta = {
                    action: 'start_guess',
                    drawerId: userId,
                    drawerName: displayName,
                    secretWord,
                    hint,
                    wordLength,
                    maskedWord,
                    durationSec,
                    startedAt: nowIso,
                    endsAt,
                    revealed: false,
                    matched: false,
                    attempts: [],
                };

                // Send secretWord ONLY to the drawer socket
                socket.emit('doodle:live_game', {
                    action: 'start_guess',
                    gameMode: 'guess',
                    userId,
                    displayName,
                    drawerId: userId,
                    drawerName: displayName,
                    secretWord,
                    hint,
                    wordLength,
                    maskedWord,
                    durationSec,
                    startedAt: nowIso,
                    endsAt,
                    gameMeta: { ...room.gameMeta },
                });

                // Send masked wordLength & hint (NEVER secretWord) to partner
                const partnerMeta = sanitizeGameMetaForUser('guess', room.gameMeta, null);
                socket.to(`room:${roomId}`).emit('doodle:live_game', {
                    action: 'start_guess',
                    gameMode: 'guess',
                    userId,
                    displayName,
                    drawerId: userId,
                    drawerName: displayName,
                    hint,
                    wordLength,
                    maskedWord,
                    durationSec,
                    startedAt: nowIso,
                    endsAt,
                    gameMeta: partnerMeta,
                });
                return;
            }

            if (action === 'guess_attempt') {
                const rawGuess = payload?.guessText ?? payload?.guess ?? payload?.text ?? '';
                const guessText = typeof rawGuess === 'string' ? rawGuess.trim().slice(0, 80) : '';
                if (!guessText) return;
                if (room.gameMode !== 'guess' || !room.gameMeta?.secretWord) return;

                const secretWord = room.gameMeta.secretWord;
                const normGuess = normalizeVietnameseGuess(guessText);
                const normSecret = normalizeVietnameseGuess(secretWord);
                const matched = normGuess.length > 0 && normGuess === normSecret;

                const attempts = Array.isArray(room.gameMeta.attempts) ? room.gameMeta.attempts : [];
                attempts.push({
                    guesserId: userId,
                    guesserName: displayName,
                    guessText,
                    matched,
                    at: nowIso,
                });
                room.gameMeta.attempts = attempts.slice(-50);

                if (matched) {
                    room.gameMeta.matched = true;
                    room.gameMeta.revealed = true;
                    room.gameMeta.winnerId = userId;
                    room.gameMeta.winnerName = displayName;
                }

                io.to(`room:${roomId}`).emit('doodle:live_game', {
                    action: 'guess_result',
                    gameMode: 'guess',
                    userId,
                    displayName,
                    matched,
                    guessText,
                    guesserId: userId,
                    guesserName: displayName,
                    ...(matched ? { word: secretWord } : {}),
                    gameMeta: matched
                        ? { ...room.gameMeta }
                        : sanitizeGameMetaForUser('guess', room.gameMeta, null),
                });
                return;
            }

            if (action === 'reveal_guess') {
                if (room.gameMode !== 'guess' || !room.gameMeta?.secretWord) return;
                room.gameMeta.revealed = true;
                io.to(`room:${roomId}`).emit('doodle:live_game', {
                    action: 'reveal_guess',
                    gameMode: 'guess',
                    userId,
                    displayName,
                    word: room.gameMeta.secretWord,
                    secretWord: room.gameMeta.secretWord,
                    gameMeta: { ...room.gameMeta },
                });
                return;
            }

            if (action === 'start_mystery_half') {
                const stage =
                    typeof payload?.stage === 'string' && payload.stage.trim()
                        ? payload.stage.trim().slice(0, 32)
                        : 'top_drawing';
                const folded = payload?.folded !== false;
                const rawFoldY = Number(payload?.foldY);
                const foldY = Number.isFinite(rawFoldY) ? Math.max(40, Math.min(280, rawFoldY)) : 160;
                const prompt =
                    typeof payload?.prompt === 'string' ? payload.prompt.trim().slice(0, 120) : '';

                room.gameMode = 'mystery_half';
                room.gameMeta = {
                    action: 'start_mystery_half',
                    starterId: userId,
                    starterName: displayName,
                    stage,
                    folded,
                    foldY,
                    ...(prompt ? { prompt } : {}),
                    startedAt: nowIso,
                };

                io.to(`room:${roomId}`).emit('doodle:live_game', {
                    action: 'start_mystery_half',
                    gameMode: 'mystery_half',
                    userId,
                    displayName,
                    gameMeta: { ...room.gameMeta },
                });
                return;
            }

            if (action === 'end_game') {
                const previousGameMode = room.gameMode;
                room.gameMode = null;
                room.gameMeta = null;

                io.to(`room:${roomId}`).emit('doodle:live_game', {
                    action: 'end_game',
                    gameMode: null,
                    previousGameMode,
                    userId,
                    displayName,
                    gameMeta: null,
                });
            }
        });

        // ── Event: food proposal / invitation (persisted in couple_rooms.pending_food_proposal!) ──
        socket.on('food:propose', async (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const senderName = socket.dbUser.display_name || 'Người ấy';
            const { foodName, emoji, category, location, foodId } = payload;

            const proposal = {
                senderId: userId,
                senderName,
                foodId: foodId || null,
                foodName: foodName || 'Món ngon',
                emoji: emoji || '🍲',
                category: category || '',
                location: location || '',
                status: 'pending',
                proposedAt: new Date().toISOString(),
            };

            try {
                await query('UPDATE couple_rooms SET pending_food_proposal = $2::jsonb WHERE id = $1', [
                    socket.coupleRoomId,
                    JSON.stringify(proposal),
                ]);
            } catch (dbErr) {
                logger.warn(`[Socket] persist pending_food_proposal failed: ${dbErr.message}`);
            }

            // Broadcast to partner in room
            socket.to(`room:${socket.coupleRoomId}`).emit('food:proposed', proposal);

            // If partner is offline, send FCM push notification (include location & category!)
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
                    if (partner.fcm_token && !isUserOnline(partner.id)) {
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
                                category: String(category || ''),
                                location: String(location || ''),
                                senderName: String(senderName),
                            },
                        });
                    }
                }
            } catch (err) {
                logger.error(`[Socket] food:propose FCM error: ${err.message}`);
            }
        });

        // ── Event: food proposal response (updates persistence + sends offline FCM to proposer!) ──
        socket.on('food:response', async (payload = {}) => {
            if (!socket.coupleRoomId) return;
            const responderName = socket.dbUser.display_name || 'Người ấy';
            const { foodName, emoji, accepted } = payload;
            const isAccepted = Boolean(accepted);

            try {
                if (isAccepted) {
                    const curRes = await query('SELECT pending_food_proposal FROM couple_rooms WHERE id = $1', [socket.coupleRoomId]);
                    const cur = curRes.rows[0]?.pending_food_proposal || {};
                    const nextProp = {
                        ...cur,
                        foodName: foodName || cur.foodName || 'Món ăn',
                        emoji: emoji || cur.emoji || '🍲',
                        status: 'accepted',
                        responderId: userId,
                        responderName,
                        respondedAt: new Date().toISOString(),
                    };
                    await query('UPDATE couple_rooms SET pending_food_proposal = $2::jsonb WHERE id = $1', [
                        socket.coupleRoomId,
                        JSON.stringify(nextProp),
                    ]);
                } else {
                    await query('UPDATE couple_rooms SET pending_food_proposal = NULL WHERE id = $1', [socket.coupleRoomId]);
                }
            } catch (dbErr) {
                logger.warn(`[Socket] food:respond persist skipped: ${dbErr.message}`);
            }

            // Broadcast response to room
            socket.to(`room:${socket.coupleRoomId}`).emit('food:responded', {
                responderId: userId,
                responderName,
                foodName: foodName || 'Món ăn',
                emoji: emoji || '🍲',
                accepted: isAccepted,
                respondedAt: new Date().toISOString(),
            });

            // Notify proposer if offline so they never miss the verdict!
            try {
                const partnerRes = await query(
                    `SELECT u.id, u.fcm_token
                     FROM users u
                     JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                     WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active'
                     LIMIT 1`,
                    [socket.coupleRoomId, userId]
                );
                const partner = partnerRes.rows[0];
                if (partner?.fcm_token && !isUserOnline(partner.id)) {
                    await sendPushNotification({
                        token: partner.fcm_token,
                        title: isAccepted
                            ? `🎉 ${responderName} chốt kèo ${foodName || 'món này'}!`
                            : `🙈 ${responderName} muốn đổi món khác`,
                        body: isAccepted
                            ? `Chuẩn bị đi ăn ${foodName || 'ngay thôi'} nhé 💕`
                            : 'Vào LOVE+ rút lại lá bài món mới nha ✨',
                        data: {
                            type: 'FOOD_PROPOSE',
                            foodName: String(foodName || ''),
                            accepted: String(isAccepted),
                        },
                    });
                }
            } catch (pushErr) {
                logger.warn(`[Socket] food:respond push skipped: ${pushErr.message}`);
            }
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
            // Ensure live doodle presence is always cleaned up on abrupt disconnect (fixes Ghost Online)
            if (socket.coupleRoomId) {
                removeSocketFromLiveDoodleRoom(
                    socket.coupleRoomId,
                    socket.id,
                    userId,
                    socket.dbUser.display_name
                );
            } else {
                for (const [rId, room] of liveDoodleRooms.entries()) {
                    if (room.participants.has(socket.id)) {
                        removeSocketFromLiveDoodleRoom(rId, socket.id, userId, socket.dbUser.display_name);
                    }
                }
            }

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
const zombieCleanupTimer = setInterval(() => {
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

    // Sweep zombie sockets out of stateful live doodle rooms as well
    for (const [roomId, room] of liveDoodleRooms.entries()) {
        const deadEntries = [];
        for (const [socketId, participant] of room.participants.entries()) {
            if (!ioInstance.sockets.sockets.has(socketId)) {
                deadEntries.push({ socketId, participant });
            }
        }
        for (const { socketId, participant } of deadEntries) {
            removeSocketFromLiveDoodleRoom(
                roomId,
                socketId,
                participant?.userId,
                participant?.displayName
            );
            cleaned++;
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
if (typeof zombieCleanupTimer.unref === 'function') {
    zombieCleanupTimer.unref();
}

module.exports = { initSocket, isUserOnline, getIO, clearLiveDoodleRoom };
