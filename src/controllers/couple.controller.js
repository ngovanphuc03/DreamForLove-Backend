const { query, transaction } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { randomInt } = require('crypto');
const { getIO } = require('../socket/socket.handler');
const { isUserOnline } = require('../socket/socket.handler');
const { sendPushNotification } = require('../config/firebase');
const logger = require('../config/logger');

const PAIRING_CODE_EXPIRY_SECONDS = 15 * 60;
const PAIRING_CODE_MAX_RETRIES = 5;

// ── Helper: generate 6-digit code ──────────────────────────────
function generateCode6() {
    return randomInt(100000, 1000000).toString();
}

// ── Default milestones per couple room ────────────────────────
const DEFAULT_MILESTONES = [
    { days: 30, label: '1 Tháng', emoji: '🌱' },
    { days: 50, label: '50 Ngày', emoji: '🎀' },
    { days: 100, label: '100 Ngày', emoji: '🌸' },
    { days: 200, label: '200 Ngày', emoji: '🌺' },
    { days: 365, label: '1 Năm', emoji: '💍' },
    { days: 500, label: '500 Ngày', emoji: '⭐' },
    { days: 730, label: '2 Năm', emoji: '💎' },
    { days: 1000, label: '1000 Ngày', emoji: '🏆' },
    { days: 1825, label: '5 Năm', emoji: '👑' },
];

const LEVEL_THRESHOLDS = [0, 100, 250, 450, 700, 1000, 1350, 1750];
const XP_PER_QUALIFIED_DAY = 25;

function computeLevelProgress(totalXp) {
    let currentLevel = 1;
    for (let i = 0; i < LEVEL_THRESHOLDS.length; i += 1) {
        if (totalXp >= LEVEL_THRESHOLDS[i]) {
            currentLevel = i + 1;
        }
    }

    const currentLevelStartXp = LEVEL_THRESHOLDS[currentLevel - 1] || 0;
    const nextLevelThresholdXp = LEVEL_THRESHOLDS[currentLevel] || (currentLevelStartXp + 450);
    const xpToNextLevel = Math.max(nextLevelThresholdXp - totalXp, 0);

    return { currentLevel, xpToNextLevel };
}

// GET /api/couple/me
async function getMyRoom(req, res, next) {
    try {
        const userResult = await query(
            `SELECT id, display_name, photo_url, gender, birth_date,
               CASE 
                 WHEN birth_date IS NOT NULL 
                 THEN DATE_PART('year', AGE((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, birth_date))::int 
                 ELSE NULL 
               END AS age
             FROM users WHERE firebase_uid = $1`,
            [req.user.uid]
        );
        if (!userResult.rows.length) {
            return res.status(404).json({ error: 'User not found' });
        }

        const uRow = userResult.rows[0];
        const userId = uRow.id;

        // Get the couple room (inclusive day count matching mobile: day 1 == 1 ngày)
        const roomResult = await query(
            `SELECT cr.*,
              GREATEST(0, ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - cr.start_date) + 1) AS days_together
       FROM couple_rooms cr
       WHERE (cr.user_a_id = $1 OR cr.user_b_id = $1)
         AND cr.status = 'active'
       LIMIT 1`,
            [userId]
        );

        if (!roomResult.rows.length) {
            // Check if user has a recently disconnected room that can still be restored
            const recoverableRes = await query(
                `SELECT cr.id, cr.delete_after, cr.start_date,
                        u.display_name AS partner_name
                 FROM couple_rooms cr
                 LEFT JOIN users u ON u.id = CASE
                     WHEN cr.user_a_id = $1 THEN cr.user_b_id
                     ELSE cr.user_a_id
                 END
                 WHERE (cr.user_a_id = $1 OR cr.user_b_id = $1)
                   AND cr.status = 'inactive'
                   AND (cr.delete_after IS NULL OR cr.delete_after > NOW())
                 ORDER BY cr.deactivated_at DESC NULLS LAST, cr.updated_at DESC
                 LIMIT 1`,
                [userId]
            );
            const rec = recoverableRes.rows[0] || null;
            return res.json({
                room: null,
                recoverable_room: rec ? {
                    id: rec.id,
                    partner_name: rec.partner_name || 'Người ấy 💕',
                    start_date: rec.start_date,
                    delete_after: rec.delete_after,
                } : null,
            });
        }

        const room = roomResult.rows[0];

        // Determine partner id (the OTHER user in the room)
        const partnerId = room.user_a_id === userId ? room.user_b_id : room.user_a_id;

        // Get partner info
        let partnerName = 'Người ấy 💕';
        let partnerAvatar = null;
        let partnerGender = null;
        let partnerBirthDate = null;
        let partnerAge = null;
        if (partnerId) {
            const partnerResult = await query(
                `SELECT display_name, photo_url, gender, birth_date,
                   CASE 
                     WHEN birth_date IS NOT NULL 
                     THEN DATE_PART('year', AGE((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, birth_date))::int 
                     ELSE NULL 
                   END AS age
                 FROM users WHERE id = $1`,
                [partnerId]
            );
            if (partnerResult.rows.length) {
                const pr = partnerResult.rows[0];
                partnerName = pr.display_name || partnerName;
                partnerAvatar = pr.photo_url;
                partnerGender = pr.gender;
                partnerBirthDate = pr.birth_date;
                partnerAge = pr.age;
            }
        }

        res.json({
            room: {
                id: room.id,
                user_display_name: uRow.display_name || 'Bạn',
                user_avatar: uRow.photo_url,
                user_gender: uRow.gender,
                user_birth_date: uRow.birth_date,
                user_age: uRow.age,
                start_date: room.start_date,
                days_together: room.days_together,
                partner_name: partnerName,
                partner_avatar: partnerAvatar,
                partner_gender: partnerGender,
                partner_birth_date: partnerBirthDate,
                partner_age: partnerAge,
                memory_photo_base64: room.memory_photo_url || room.memory_photo_base64 || null,
                secret_love_note: room.secret_love_note || null,
                secret_love_note_updated_at: room.secret_love_note_updated_at || null,
                secret_love_note_author_id: room.secret_love_note_author_id || null,
                love_coins: room.love_coins ?? 50,
                pending_food_proposal: room.pending_food_proposal || null,
                is_active: room.status === 'active',
                is_premium: room.is_premium || false,
            }
        });
    } catch (err) {
        next(err);
    }
}

// POST /api/couple/generate-code
async function generateCode(req, res, next) {
    try {
        const userResult = await query(
            'SELECT id FROM users WHERE firebase_uid = $1',
            [req.user.uid]
        );
        const userId = userResult.rows[0]?.id;
        if (!userId) return res.status(404).json({ error: 'User not found' });

        const activeRoomResult = await query(
            `SELECT id
             FROM couple_rooms
             WHERE status = 'active'
               AND (user_a_id = $1 OR user_b_id = $1)
             LIMIT 1`,
            [userId]
        );
        if (activeRoomResult.rows.length) {
            return res.status(409).json({
                error: 'Bạn đang trong một phòng đôi hoạt động, không thể tạo mã mới.',
            });
        }

        // Invalidate existing codes
        await query(
            'UPDATE pairing_codes SET used = TRUE WHERE user_id = $1 AND NOT used',
            [userId]
        );

        // Generate unique code and insert securely to avoid race conditions
        let code;
        let inserted = false;
        let retries = 0;

        while (!inserted && retries < PAIRING_CODE_MAX_RETRIES) {
            code = generateCode6();
            const insertResult = await query(
                `INSERT INTO pairing_codes (id, code, user_id)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (code) DO NOTHING
                 RETURNING id`,
                [uuidv4(), code, userId]
            );
            if (insertResult.rowCount > 0) {
                inserted = true;
            }
            retries++;
        }

        if (!inserted) {
            throw new Error('Could not generate a unique pairing code. Please try again.');
        }

        res.json({ code, expires_in_seconds: PAIRING_CODE_EXPIRY_SECONDS });
    } catch (err) {
        next(err);
    }
}

// POST /api/couple/join
async function joinWithCode(req, res, next) {
    try {
        const { code, start_date } = req.body;

        // Fetch user B (the one joining)
        const userBResult = await query(
            'SELECT id FROM users WHERE firebase_uid = $1',
            [req.user.uid]
        );
        const userBId = userBResult.rows[0]?.id;
        if (!userBId) return res.status(404).json({ error: 'User not found' });

        await transaction(async (client) => {
            // Validate code
            const codeResult = await client.query(
                `SELECT * FROM pairing_codes
         WHERE code = $1 AND NOT used AND expires_at > NOW()`,
                [code]
            );

            if (!codeResult.rows.length) {
                const err = new Error('Mã không hợp lệ hoặc đã hết hạn');
                err.statusCode = 400;
                throw err;
            }

            const pairingCode = codeResult.rows[0];
            let userAId = pairingCode.user_id;

            const userBActiveRoom = await client.query(
                `SELECT id
                                 FROM couple_rooms
                                 WHERE status = 'active'
                                     AND (user_a_id = $1 OR user_b_id = $1)
                                 LIMIT 1`,
                [userBId]
            );
            if (userBActiveRoom.rows.length) {
                const err = new Error('Bạn đã có phòng đôi đang hoạt động');
                err.statusCode = 409;
                throw err;
            }

            // Prevent self-pairing (in dev mode: auto-create a second user)
            if (userAId === userBId) {
                if (process.env.NODE_ENV !== 'production') {
                    // Dev mode: create a fake partner so pairing works
                    const devPartner = await client.query(
                        `INSERT INTO users (id, firebase_uid, email, display_name, photo_url, provider)
                         VALUES ($1, $2, $3, $4, $5, $6)
                         ON CONFLICT (firebase_uid) DO UPDATE SET display_name = $4
                         RETURNING id`,
                        [uuidv4(), 'dev_partner_002', 'partner@dreamforlove.app', 'Người Ấy 💕', null, 'dev']
                    );
                    // Re-assign code ownership to the partner
                    await client.query(
                        'UPDATE pairing_codes SET user_id = $1 WHERE id = $2',
                        [devPartner.rows[0].id, pairingCode.id]
                    );
                    // Now userA becomes the partner
                    // eslint-disable-next-line no-param-reassign
                    userAId = devPartner.rows[0].id;
                } else {
                    const err = new Error('Không thể ghép đôi với chính mình!');
                    err.statusCode = 400;
                    throw err;
                }
            }

            const userAActiveRoom = await client.query(
                `SELECT id
                 FROM couple_rooms
                 WHERE status = 'active'
                   AND (user_a_id = $1 OR user_b_id = $1)
                 LIMIT 1`,
                [userAId]
            );
            if (userAActiveRoom.rows.length) {
                const err = new Error('Người tạo mã đã có phòng đôi đang hoạt động');
                err.statusCode = 409;
                throw err;
            }

            // Mark code as used
            await client.query(
                'UPDATE pairing_codes SET used = TRUE WHERE id = $1',
                [pairingCode.id]
            );

            // Create couple room
            const roomId = uuidv4();
            const roomResult = await client.query(
                `INSERT INTO couple_rooms (id, user_a_id, user_b_id, start_date)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
                [roomId, userAId, userBId, start_date]
            );
            const room = roomResult.rows[0];

            // Insert default milestones (single batch insert)
            const milestoneValues = [];
            const milestoneParams = [];
            DEFAULT_MILESTONES.forEach((m, idx) => {
                const offset = idx * 5;
                milestoneValues.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5})`);
                milestoneParams.push(uuidv4(), roomId, m.label, m.days, m.emoji);
            });
            await client.query(
                `INSERT INTO milestones (id, couple_room_id, label, target_days, emoji)
                 VALUES ${milestoneValues.join(', ')}`,
                milestoneParams
            );

            // Auto-create couple pet for the new room
            await client.query(
                `INSERT INTO couple_pet (id, couple_room_id)
                 VALUES ($1, $2)
                 ON CONFLICT (couple_room_id) DO NOTHING`,
                [uuidv4(), roomId]
            );

            // Get partner info (user A - the one who generated the code)
            const partnerResult = await client.query(
                'SELECT display_name, photo_url FROM users WHERE id = $1',
                [userAId]
            );
            const partner = partnerResult.rows[0];

            // Get user B info (current user joining) to send back
            const userBInfoResult = await client.query(
                'SELECT display_name, photo_url FROM users WHERE id = $1',
                [userBId]
            );
            const userBInfo = userBInfoResult.rows[0];

            // Notify user A (code generator) via socket that pairing completed
            const io = getIO();
            if (io) {
                io.to(`user:${userAId}`).emit('pairing:completed', {
                    roomId: room.id,
                    partnerId: userBId,
                    partnerName: userBInfo?.display_name || 'Người ấy 💕',
                    partnerAvatar: userBInfo?.photo_url,
                    startDate: room.start_date,
                });
            }

            return res.json({
                id: room.id,
                user_display_name: userBInfo?.display_name || 'Bạn',
                user_avatar: userBInfo?.photo_url,
                partner_name: partner?.display_name || 'Người ấy 💕',
                partner_avatar: partner?.photo_url,
                start_date: room.start_date,
                days_together: Math.floor((Date.now() - new Date(room.start_date).getTime()) / 86400000),
                is_active: true,
                is_premium: false,
            });
        });
    } catch (err) {
        next(err);
    }
}

// GET /api/couple/progress
async function getProgress(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const partnerId = req.coupleRoom.user_a_id === userId
            ? req.coupleRoom.user_b_id
            : req.coupleRoom.user_a_id;

        const progressResult = await query(
            `WITH today_check AS (
                SELECT
                    COALESCE(BOOL_OR(user_id = $2), FALSE) AS me_done,
                    COALESCE(BOOL_OR($3::uuid IS NOT NULL AND user_id = $3::uuid), FALSE) AS partner_done
                FROM mood_logs
                WHERE couple_room_id = $1
                  AND (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            ),
            qualified_days AS (
                SELECT (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day
                FROM mood_logs
                WHERE couple_room_id = $1
                GROUP BY 1
                HAVING BOOL_OR(user_id = $2)
                   AND BOOL_OR($3::uuid IS NOT NULL AND user_id = $3::uuid)
            ),
            today_status AS (
                SELECT
                    COALESCE(BOOL_OR(day = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date), FALSE) AS today_done,
                    COALESCE(BOOL_OR(day = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1), FALSE) AS yesterday_done
                FROM qualified_days
            ),
            ranked AS (
                SELECT
                    q.day,
                    ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - (CASE WHEN ts.today_done THEN 0 ELSE 1 END) - q.day) AS day_offset,
                    ROW_NUMBER() OVER (ORDER BY q.day DESC) - 1 AS rn
                FROM qualified_days q
                CROSS JOIN today_status ts
                WHERE (ts.today_done OR ts.yesterday_done)
                  AND q.day <= (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            ),
            current_streak_calc AS (
                SELECT COALESCE(COUNT(*), 0)::int AS current_streak
                FROM ranked
                WHERE day_offset = rn
            ),
            grouped_streaks AS (
                SELECT
                    day,
                    day - (ROW_NUMBER() OVER (ORDER BY day))::int AS grp
                FROM qualified_days
            ),
            best_streak_calc AS (
                SELECT COALESCE(MAX(len), 0)::int AS best_streak
                FROM (
                    SELECT COUNT(*)::int AS len
                    FROM grouped_streaks
                    GROUP BY grp
                ) s
            ),
            total_days_calc AS (
                SELECT COALESCE(COUNT(*), 0)::int AS total_qualified_days
                FROM qualified_days
            )
            SELECT
                COALESCE(tc.me_done, FALSE) AS me_done,
                COALESCE(tc.partner_done, FALSE) AS partner_done,
                COALESCE(cs.current_streak, 0)::int AS current_streak,
                COALESCE(bs.best_streak, 0)::int AS best_streak,
                COALESCE(td.total_qualified_days, 0)::int AS total_qualified_days
            FROM (SELECT 1) _dummy
            LEFT JOIN today_check tc ON TRUE
            LEFT JOIN current_streak_calc cs ON TRUE
            LEFT JOIN best_streak_calc bs ON TRUE
            LEFT JOIN total_days_calc td ON TRUE`,
            [roomId, userId, partnerId || null]
        );

        const row = progressResult.rows[0] || {};
        const meDone = row.me_done === true;
        const partnerDone = row.partner_done === true;
        const qualifiedToday = meDone && partnerDone;

        const currentStreak = row.current_streak || 0;
        const bestStreak = row.best_streak || 0;
        const totalQualifiedDays = row.total_qualified_days || 0;

        const totalXp = totalQualifiedDays * XP_PER_QUALIFIED_DAY;
        const { currentLevel, xpToNextLevel } = computeLevelProgress(totalXp);

        return res.json({
            data: {
                currentStreak,
                bestStreak,
                totalXp,
                currentLevel,
                xpToNextLevel,
                freezeCount: 0,
                today: {
                    meDone,
                    partnerDone,
                    qualified: qualifiedToday,
                },
            },
        });
    } catch (err) {
        return next(err);
    }
}

// DELETE /api/couple/me  (Soft delete)
async function disconnect(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const retentionDays = Number(process.env.DATA_RETENTION_DAYS) || 30;

        await query(
            `UPDATE couple_rooms SET
         status         = 'inactive',
         deactivated_at = NOW(),
         delete_after   = NOW() + INTERVAL '1 day' * $2,
         updated_at     = NOW()
       WHERE id = $1`,
            [roomId, retentionDays]
        );

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).emit('couple:disconnected', {
                roomId,
                byUserId: userId,
                at: new Date().toISOString(),
            });
            // Evict sockets from the deactivated room channel so stale connections cannot receive events
            io.in(`room:${roomId}`).socketsLeave(`room:${roomId}`);
        }

        res.json({ success: true, message: 'Đã ngắt kết nối. Dữ liệu sẽ được xóa sau 30 ngày.' });
    } catch (err) {
        next(err);
    }
}

// POST /api/couple/reconnect  (Restore recently disconnected room within retention window)
async function reconnect(req, res, next) {
    try {
        const userResult = await query(
            'SELECT id, display_name, photo_url FROM users WHERE firebase_uid = $1',
            [req.user.uid]
        );
        const me = userResult.rows[0];
        if (!me) return res.status(404).json({ error: 'User not found' });

        // Ensure current user doesn't already have an active room
        const activeCheck = await query(
            `SELECT id FROM couple_rooms
             WHERE status = 'active' AND (user_a_id = $1 OR user_b_id = $1)
             LIMIT 1`,
            [me.id]
        );
        if (activeCheck.rows.length) {
            return res.status(409).json({ error: 'Bạn đã có phòng đôi đang hoạt động.' });
        }

        const inactiveRes = await query(
            `SELECT * FROM couple_rooms
             WHERE (user_a_id = $1 OR user_b_id = $1)
               AND status = 'inactive'
               AND (delete_after IS NULL OR delete_after > NOW())
             ORDER BY deactivated_at DESC NULLS LAST, updated_at DESC
             LIMIT 1`,
            [me.id]
        );
        if (!inactiveRes.rows.length) {
            return res.status(404).json({ error: 'Không tìm thấy phòng đôi cũ nào có thể khôi phục.' });
        }

        const room = inactiveRes.rows[0];
        const partnerId = room.user_a_id === me.id ? room.user_b_id : room.user_a_id;

        if (partnerId) {
            const partnerActive = await query(
                `SELECT id FROM couple_rooms
                 WHERE status = 'active' AND (user_a_id = $1 OR user_b_id = $1)
                 LIMIT 1`,
                [partnerId]
            );
            if (partnerActive.rows.length) {
                return res.status(409).json({ error: 'Người ấy hiện đang ở trong một phòng đôi khác.' });
            }
        }

        const restoredRes = await query(
            `UPDATE couple_rooms
             SET status = 'active',
                 deactivated_at = NULL,
                 delete_after = NULL,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *, ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - start_date) AS days_together`,
            [room.id]
        );
        const restored = restoredRes.rows[0];

        const io = getIO();
        if (io && partnerId) {
            io.to(`user:${partnerId}`).emit('pairing:completed', {
                roomId: restored.id,
                partnerId: me.id,
                partnerName: me.display_name || 'Người ấy 💕',
                partnerAvatar: me.photo_url,
                startDate: restored.start_date,
                restored: true,
            });
        }

        return res.json({
            success: true,
            message: 'Đã khôi phục phòng đôi thành công 💕',
            roomId: restored.id,
            days_together: restored.days_together,
        });
    } catch (err) {
        next(err);
    }
}

// POST /api/couple/heartbeat (HTTP fallback for ping:partner socket event)
async function sendHeartbeat(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;

        const partnerResult = await query(
            `SELECT u.id, u.fcm_token, u.display_name
             FROM couple_rooms cr
             JOIN users u ON (
               (cr.user_a_id = $1 AND cr.user_b_id = u.id) OR
               (cr.user_b_id = $1 AND cr.user_a_id = u.id)
             )
             WHERE cr.id = $2 AND cr.status = 'active'
             LIMIT 1`,
            [userId, roomId]
        );

        const partner = partnerResult.rows[0];
        if (!partner?.id) {
            return res.status(404).json({
                delivered: false,
                reason: 'partner_not_found',
                message: 'Không tìm thấy đối phương trong phòng đôi.',
            });
        }

        const partnerOnline = isUserOnline(partner.id);
        const allowedPingTypes = ['heartbeat', 'hug', 'cardiac_surge', 'reaction'];
        const rawType = typeof req.body?.type === 'string' ? req.body.type : 'heartbeat';
        const pingType = allowedPingTypes.includes(rawType) ? rawType : 'heartbeat';
        const reactionEmoji = typeof req.body?.emoji === 'string' ? req.body.emoji.trim().slice(0, 12) : null;

        // Realtime delivery to partner sockets (if connected)
        const io = getIO();
        if (io) {
            io.to(`user:${partner.id}`).emit('partner:ping', {
                userId,
                displayName: req.dbUser.display_name,
                type: pingType,
                ...(reactionEmoji ? { emoji: reactionEmoji } : {}),
            });
        }

        // Push fallback for offline/background partner
        let pushSent = false;
        let pushReason = partner.fcm_token ? 'queued' : 'missing_fcm_token';

        if (partner.fcm_token) {
            try {
                let pushTitle = `${req.dbUser.display_name} nhớ bạn 💕`;
                let pushBody = 'Chạm vào để xem rung tim!';
                let pushDataType = 'HEARTBEAT_PING';

                if (pingType === 'hug') {
                    pushTitle = `${req.dbUser.display_name} gửi một cái ôm ấm áp 🤗`;
                    pushBody = 'Một cái ôm siết chặt tràn đầy yêu thương từ người ấy 💕';
                    pushDataType = 'WARM_HUG';
                } else if (pingType === 'cardiac_surge') {
                    pushTitle = `💓 ${req.dbUser.display_name} gửi sóng nhịp tim cực mạnh!`;
                    pushBody = 'Trái tim người ấy đang đập loạn nhịp vì bạn đó ✨';
                    pushDataType = 'CARDIAC_SURGE';
                } else if (pingType === 'reaction') {
                    pushTitle = `${reactionEmoji || '✨'} ${req.dbUser.display_name} thả cảm xúc cho bạn`;
                    pushBody = 'Mở LOVE+ xem cảm xúc ngọt ngào từ người ấy nhé 💕';
                    pushDataType = 'PARTNER_REACTION';
                }

                pushSent = await sendPushNotification({
                    token: partner.fcm_token,
                    title: pushTitle,
                    body: pushBody,
                    data: {
                        type: pushDataType,
                        displayName: req.dbUser.display_name || 'Người ấy',
                        senderName: req.dbUser.display_name || 'Người ấy',
                        ...(reactionEmoji ? { emoji: reactionEmoji } : {}),
                    },
                });
                pushReason = pushSent ? 'sent' : 'push_send_failed';
            } catch (_) {
                pushSent = false;
                pushReason = 'push_error';
            }
        }

        return res.json({
            delivered: true,
            partnerOnline,
            partnerId: partner.id,
            pushSent,
            pushReason,
            via: 'http_fallback',
        });
    } catch (err) {
        next(err);
    }
}

// PATCH /api/couple/memory-photo
async function updateMemoryPhoto(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const raw = req.body?.image_base64;
        const normalized = typeof raw === 'string' && raw.trim().length
            ? raw.trim()
            : null;

        const result = await query(
            `UPDATE couple_rooms
             SET memory_photo_base64 = $2,
                 memory_photo_url = NULL,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING id, memory_photo_base64, updated_at`,
            [roomId, normalized]
        );

        const updated = result.rows[0];
        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).emit('couple:memory-photo-updated', {
                roomId,
                byUserId: userId,
                hasPhoto: !!updated?.memory_photo_base64,
                updatedAt: updated?.updated_at || new Date().toISOString(),
            });
        }

        // Send FCM push so partner's Locket Home Widget refreshes in background too
        if (updated?.memory_photo_base64) {
            try {
                const partnerRes = await query(
                    `SELECT u.id, u.fcm_token
                     FROM users u
                     JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                     WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active'
                     LIMIT 1`,
                    [roomId, userId]
                );
                const partner = partnerRes.rows[0];
                if (partner?.fcm_token) {
                    const senderName = req.dbUser?.display_name || 'Người ấy';
                    await sendPushNotification({
                        token: partner.fcm_token,
                        title: `📸 ${senderName} vừa đổi ảnh kỷ niệm đôi ta!`,
                        body: 'Mở LOVE+ hoặc xem ngay trên Widget màn hình chính nhé 💕',
                        data: {
                            type: 'memory_photo_update',
                            roomId: String(roomId),
                            senderName: String(senderName),
                        },
                    });
                }
            } catch (pushErr) {
                logger.warn(`[Couple] Memory photo push failed: ${pushErr.message}`);
            }
        }

        return res.json({
            success: true,
            roomId,
            hasPhoto: !!updated?.memory_photo_base64,
            memory_photo_base64: updated?.memory_photo_base64 || null,
            updated_at: updated?.updated_at || new Date().toISOString(),
        });
    } catch (err) {
        next(err);
    }
}

// ── Update Start Date ────────────────────────────────────────────
async function updateStartDate(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const { start_date } = req.body;

        const result = await query(
            `UPDATE couple_rooms
             SET start_date = $2,
                 updated_at = NOW()
             WHERE id = $1 AND status = 'active'
             RETURNING id, start_date, GREATEST(0, ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - start_date) + 1) AS days_together`,
            [roomId, start_date]
        );

        if (!result.rows.length) {
            return res.status(404).json({ error: 'Couple room not found' });
        }

        const updated = result.rows[0];

        // Notify partner via socket if connected
        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).emit('couple:start-date-updated', {
                roomId,
                startDate: updated.start_date,
                daysTogether: updated.days_together,
            });
        }

        res.json({
            success: true,
            start_date: updated.start_date,
            days_together: updated.days_together,
        });
    } catch (err) {
        next(err);
    }
}

// ── Milestones CRUD ──────────────────────────────────────────────
async function getMilestones(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const result = await query(
            'SELECT * FROM milestones WHERE couple_room_id = $1 ORDER BY target_days ASC',
            [roomId]
        );
        res.json({ milestones: result.rows });
    } catch (err) {
        next(err);
    }
}

async function createMilestone(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const { label, target_days, emoji } = req.body;

        const result = await query(
            `INSERT INTO milestones (id, couple_room_id, label, target_days, emoji, is_custom)
             VALUES ($1, $2, $3, $4, $5, TRUE)
             RETURNING *`,
            [uuidv4(), roomId, label, target_days, emoji || '🎯']
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        next(err);
    }
}

async function updateMilestone(req, res, next) {
    try {
        const { id } = req.params;
        const roomId = req.coupleRoom.id;
        const { label, target_days, emoji } = req.body;

        const result = await query(
            `UPDATE milestones
             SET label = COALESCE($3, label),
                 target_days = COALESCE($4, target_days),
                 emoji = COALESCE($5, emoji)
             WHERE id = $1 AND couple_room_id = $2
             RETURNING *`,
            [id, roomId, label, target_days, emoji]
        );

        if (!result.rows.length) {
            return res.status(404).json({ error: 'Milestone not found' });
        }
        res.json(result.rows[0]);
    } catch (err) {
        next(err);
    }
}

async function deleteMilestone(req, res, next) {
    try {
        const { id } = req.params;
        const roomId = req.coupleRoom.id;
        await query('DELETE FROM milestones WHERE id = $1 AND couple_room_id = $2', [id, roomId]);
        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// PATCH /api/couple/secret-love-note
async function updateSecretLoveNote(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const { note } = req.body;

        const sanitizedNote = typeof note === 'string' ? note.trim() : '';

        const result = await query(
            `UPDATE couple_rooms
             SET secret_love_note = $1,
                 secret_love_note_updated_at = NOW(),
                 secret_love_note_author_id = $2
             WHERE id = $3
             RETURNING secret_love_note, secret_love_note_updated_at, secret_love_note_author_id`,
            [sanitizedNote.length > 0 ? sanitizedNote : null, userId, roomId]
        );

        const updated = result.rows[0];
        const authorName = req.dbUser.display_name || 'Người ấy';

        // Persist non-empty note to love_letters archive so partner letters are never destroyed
        if (sanitizedNote.length > 0) {
            try {
                await query(
                    `INSERT INTO love_letters (id, couple_room_id, author_id, author_name, content)
                     VALUES ($1, $2, $3, $4, $5)`,
                    [uuidv4(), roomId, userId, authorName, sanitizedNote]
                );
            } catch (archErr) {
                logger.warn(`[Couple] Love letter archive warning: ${archErr.message}`);
            }
        }

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).emit('couple:secret-note-updated', {
                roomId,
                secretLoveNote: updated.secret_love_note,
                secretLoveNoteUpdatedAt: updated.secret_love_note_updated_at,
                secretLoveNoteAuthorId: updated.secret_love_note_author_id,
                authorName,
            });
        }

        // Push notification cho đối phương nếu offline và có thư mới
        if (sanitizedNote.length > 0) {
            try {
                const partnerRes = await query(
                    `SELECT u.id, u.fcm_token
                     FROM users u
                     JOIN couple_rooms cr ON (cr.user_a_id = u.id OR cr.user_b_id = u.id)
                     WHERE cr.id = $1 AND u.id != $2 AND cr.status = 'active'
                     LIMIT 1`,
                    [roomId, userId]
                );
                if (partnerRes.rows.length) {
                    const partner = partnerRes.rows[0];
                    if (partner.fcm_token) {
                        await sendPushNotification({
                            token: partner.fcm_token,
                            title: `💌 Bức thư tình bí mật từ ${authorName}!`,
                            body: 'Chạm vào để lật mặt sau tấm ảnh và đọc thư nhé 💕',
                            data: { type: 'SECRET_LOVE_NOTE' },
                        });
                    }
                }
            } catch (pushErr) {
                logger.warn(`[Couple] Secret note push failed: ${pushErr.message}`);
            }
        }

        res.json({
            success: true,
            secret_love_note: updated.secret_love_note,
            secret_love_note_updated_at: updated.secret_love_note_updated_at,
            secret_love_note_author_id: updated.secret_love_note_author_id,
        });
    } catch (err) {
        next(err);
    }
}

// GET /api/couple/love-letters – archive of past secret love notes
async function getLoveLetters(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const result = await query(
            `SELECT id, author_id, author_name, content, created_at
             FROM love_letters
             WHERE couple_room_id = $1
             ORDER BY created_at DESC
             LIMIT 40`,
            [roomId]
        );
        res.json({ letters: result.rows });
    } catch (err) {
        next(err);
    }
}

// GET /api/couple/cheatsheet – "Gu Của Người Ấy" (both mine & partner's preferences)
async function getCheatsheet(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const result = await query(
            `SELECT pc.*, u.display_name
             FROM partner_cheatsheets pc
             JOIN users u ON pc.user_id = u.id
             WHERE pc.couple_room_id = $1`,
            [roomId]
        );
        const mine = result.rows.find((r) => r.user_id === userId) || null;
        const partner = result.rows.find((r) => r.user_id !== userId) || null;
        res.json({ my_cheatsheet: mine, partner_cheatsheet: partner });
    } catch (err) {
        next(err);
    }
}

// PUT /api/couple/cheatsheet – save current user's preferences for partner to read
async function updateCheatsheet(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const b = req.body || {};
        const pick = (k, max = 255) => (typeof b[k] === 'string' ? b[k].trim().slice(0, max) : '');

        const result = await query(
            `INSERT INTO partner_cheatsheets (
                couple_room_id, user_id,
                drink_name, drink_sugar, drink_ice, drink_topping, drink_notes,
                food_dislikes, food_spice_level, food_allergies, favorite_dishes,
                shoe_size, clothing_size, ring_size, style_notes,
                lipstick_shade, favorite_scent, special_notes, updated_at
             ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, NOW()
             )
             ON CONFLICT (couple_room_id, user_id) DO UPDATE SET
                drink_name = EXCLUDED.drink_name,
                drink_sugar = EXCLUDED.drink_sugar,
                drink_ice = EXCLUDED.drink_ice,
                drink_topping = EXCLUDED.drink_topping,
                drink_notes = EXCLUDED.drink_notes,
                food_dislikes = EXCLUDED.food_dislikes,
                food_spice_level = EXCLUDED.food_spice_level,
                food_allergies = EXCLUDED.food_allergies,
                favorite_dishes = EXCLUDED.favorite_dishes,
                shoe_size = EXCLUDED.shoe_size,
                clothing_size = EXCLUDED.clothing_size,
                ring_size = EXCLUDED.ring_size,
                style_notes = EXCLUDED.style_notes,
                lipstick_shade = EXCLUDED.lipstick_shade,
                favorite_scent = EXCLUDED.favorite_scent,
                special_notes = EXCLUDED.special_notes,
                updated_at = NOW()
             RETURNING *`,
            [
                roomId,
                userId,
                pick('drink_name', 255),
                pick('drink_sugar', 50),
                pick('drink_ice', 50),
                pick('drink_topping', 255),
                pick('drink_notes', 500),
                pick('food_dislikes', 500),
                pick('food_spice_level', 100),
                pick('food_allergies', 500),
                pick('favorite_dishes', 500),
                pick('shoe_size', 50),
                pick('clothing_size', 50),
                pick('ring_size', 50),
                pick('style_notes', 500),
                pick('lipstick_shade', 255),
                pick('favorite_scent', 255),
                pick('special_notes', 1000),
            ]
        );

        const saved = result.rows[0];
        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('couple:cheatsheet_updated', {
                userId,
                cheatsheet: saved,
            });
        }

        res.json({ success: true, cheatsheet: saved });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    getMyRoom, generateCode, joinWithCode, disconnect, reconnect,
    getProgress,
    getMilestones, createMilestone, updateMilestone, deleteMilestone,
    sendHeartbeat, updateMemoryPhoto, updateStartDate, updateSecretLoveNote,
    getLoveLetters, getCheatsheet, updateCheatsheet,
};

