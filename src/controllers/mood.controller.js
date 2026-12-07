const { query, transaction } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { sendPushNotification } = require('../config/firebase');
const { getIO, isUserOnline } = require('../socket/socket.handler');
const { awardLoveCoins, REWARD_PRESETS } = require('../services/loveCoinReward.service');

// GET /api/mood/current
async function getCurrent(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;

        const result = await query(
            `SELECT DISTINCT ON (user_id)
              id, type, note, user_id, couple_room_id, voice_note_base64, voice_duration_seconds, reactions, created_at
       FROM mood_logs
       WHERE couple_room_id = $1
         AND (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
       ORDER BY user_id, created_at DESC`,
            [roomId]
        );

        const myMood = result.rows.find(r => r.user_id === userId) ?? null;
        const partnerMood = result.rows.find(r => r.user_id !== userId) ?? null;

        res.json({ my_mood: myMood, partner_mood: partnerMood });
    } catch (err) {
        next(err);
    }
}

// GET /api/mood/history?page=1&limit=30
async function getHistory(req, res, next) {
    try {
        const { id: roomId } = req.coupleRoom;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 30));
        const offset = (page - 1) * limit;

        const countResult = await query(
            'SELECT COUNT(*)::int AS total FROM mood_logs WHERE couple_room_id = $1',
            [roomId]
        );
        const total = countResult.rows[0].total;

        const result = await query(
            `SELECT ml.*, u.display_name AS user_name
       FROM mood_logs ml
       JOIN users u ON ml.user_id = u.id
       WHERE ml.couple_room_id = $1
       ORDER BY ml.created_at DESC
       LIMIT $2 OFFSET $3`,
            [roomId, limit, offset]
        );

        res.json({
            entries: result.rows,
            total,
            page,
            limit,
            total_pages: Math.ceil(total / limit),
        });
    } catch (err) {
        next(err);
    }
}

// POST /api/mood
async function create(req, res, next) {
    try {
        const { type, note, voice_note_base64, voice_duration_seconds } = req.body;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;

        const durationSec = Math.max(0, Math.min(15, parseInt(voice_duration_seconds, 10) || 0));

        const { entry, partner, rewardResult } = await transaction(async (client) => {
            const inserted = await client.query(
                `INSERT INTO mood_logs (id, couple_room_id, user_id, type, note, voice_note_base64, voice_duration_seconds)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING *`,
                [uuidv4(), roomId, userId, type, note || null, voice_note_base64 || null, durationSec]
            );

            const moodEntry = inserted.rows[0];

            const partnerResult = await client.query(
                `SELECT u.id, u.fcm_token, u.display_name
                 FROM couple_rooms cr
                 JOIN users u ON (
                   CASE WHEN cr.user_a_id = $1 THEN cr.user_b_id ELSE cr.user_a_id END = u.id
                 )
                 WHERE cr.id = $2`,
                [userId, roomId]
            );

            const partnerData = partnerResult.rows[0] || null;

            let reward = null;
            if (partnerData?.id) {
                const qualifiedResult = await client.query(
                    `SELECT
                        COALESCE(BOOL_OR(user_id = $2), FALSE) AS me_done,
                        COALESCE(BOOL_OR($3::uuid IS NOT NULL AND user_id = $3::uuid), FALSE) AS partner_done,
                        (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS day_key
                     FROM mood_logs
                     WHERE couple_room_id = $1
                       AND (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`,
                    [roomId, userId, partnerData.id]
                );

                const row = qualifiedResult.rows[0] || {};
                const qualifiedToday = row.me_done === true && row.partner_done === true;
                if (qualifiedToday) {
                    reward = await awardLoveCoins({
                        client,
                        coupleRoomId: roomId,
                        rewardType: REWARD_PRESETS.moodDailyPair.type,
                        rewardKey: row.day_key,
                        coins: REWARD_PRESETS.moodDailyPair.coins,
                        awardedBy: userId,
                        metadata: {
                            source: 'mood.create',
                            type,
                        },
                    });
                }
            }

            return {
                entry: moodEntry,
                partner: partnerData,
                rewardResult: reward,
            };
        });

        // ── Emit real-time to partner ─────────────────────────
        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit(
                'partner_mood_update',
                entry
            );
        }

        // ── Push notification if partner offline (include 🎙️ for voice-only whispers!) ──
        if (partner?.fcm_token && !isUserOnline(partner.id)) {
            const senderName = req.dbUser?.display_name || 'Bạn ơi';
            const moodMeta = {
                happy: ['😊', 'vui vẻ'],
                sad: ['😢', 'hơi buồn'],
                miss: ['🥺', 'nhớ bạn'],
                angry: ['😤', 'đang giận'],
                love: ['🥰', 'yêu bạn lắm'],
                pout: ['😠', 'đang dỗi xíu'],
                tired: ['😩', 'mệt xỉu'],
                hungry: ['🤤', 'thèm ăn quá'],
                sleepy: ['😴', 'buồn ngủ'],
                anxious: ['😟', 'hơi lo lắng'],
            };
            const [mEmoji, mLabel] = moodMeta[type] || ['💕', 'có tâm trạng mới'];
            const hasVoice = Boolean(voice_note_base64 && voice_note_base64.length > 0);
            const pushBody = note
                ? (hasVoice ? `🎙️ “${note}”` : `“${note}”`)
                : (hasVoice
                    ? `🎙️ Đã gửi lời nhắn thoại (${durationSec || 1}s) — chạm để nghe nhé 💕`
                    : `Đang cảm thấy ${mLabel}`);
            await sendPushNotification({
                token: partner.fcm_token,
                title: `${senderName} ${mEmoji}`,
                body: pushBody,
                data: {
                    type: 'MOOD_UPDATE',
                    mood: type,
                    note: note || '',
                    senderName,
                },
            });
        }

        res.status(201).json({
            ...entry,
            reward_coins: rewardResult?.awarded ? rewardResult.coins : 0,
        });
    } catch (err) {
        next(err);
    }
}

// POST /api/mood/:id/react – react/comfort partner's mood
async function reactToMood(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const displayName = req.dbUser.display_name || 'Người ấy';
        const emoji = String(req.body.emoji || '').trim().slice(0, 12);

        const cur = await query(
            'SELECT id, user_id, reactions FROM mood_logs WHERE id = $1 AND couple_room_id = $2',
            [id, roomId]
        );
        if (!cur.rows.length) {
            return res.status(404).json({ error: 'Mood entry not found' });
        }

        const existing = Array.isArray(cur.rows[0].reactions) ? cur.rows[0].reactions : [];
        const filtered = existing.filter((r) => r && r.userId !== userId);
        const nextReactions = [
            ...filtered,
            { userId, displayName, emoji, createdAt: new Date().toISOString() },
        ];

        await query('UPDATE mood_logs SET reactions = $2::jsonb WHERE id = $1', [
            id,
            JSON.stringify(nextReactions),
        ]);

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('mood:reaction', {
                id,
                reactions: nextReactions,
                actorName: displayName,
                emoji,
            });
        }

        // Notify mood author if offline
        const authorId = cur.rows[0].user_id;
        if (authorId && authorId !== userId && !isUserOnline(authorId)) {
            const authorRes = await query('SELECT fcm_token FROM users WHERE id = $1', [authorId]);
            if (authorRes.rows[0]?.fcm_token) {
                await sendPushNotification({
                    token: authorRes.rows[0].fcm_token,
                    title: `${emoji} ${displayName} vừa thả cảm xúc cho tâm trạng của bạn`,
                    body: 'Chạm mở LOVE+ xem người ấy dỗ dành bạn nè 💕',
                    data: { type: 'MOOD_UPDATE', senderName: displayName },
                });
            }
        }

        res.json({ success: true, id, reactions: nextReactions });
    } catch (err) {
        next(err);
    }
}

// DELETE /api/mood/:id – delete own mood entry
async function remove(req, res, next) {
    try {
        const { id } = req.params;
        const { id: roomId } = req.coupleRoom;
        const userId = req.dbUser.id;
        const resDel = await query(
            'DELETE FROM mood_logs WHERE id = $1 AND couple_room_id = $2 AND user_id = $3 RETURNING id',
            [id, roomId, userId]
        );
        if (!resDel.rows.length) {
            return res.status(404).json({ error: 'Mood entry not found' });
        }
        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('mood:deleted', { id });
        }
        res.json({ success: true, id });
    } catch (err) {
        next(err);
    }
}

module.exports = { getCurrent, getHistory, create, reactToMood, remove };
