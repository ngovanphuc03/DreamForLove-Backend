const { query } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { getIO } = require('../socket/socket.handler');
const { sendPushNotification } = require('../config/firebase');
const logger = require('../config/logger');

// ── Kho 100 câu hỏi tình yêu đôi lứa chọn lọc ──────────────────
const ROMANTIC_QUESTIONS = [
    'Điều gì hôm nay ở đối phương khiến bạn cảm thấy bình yên và ấm áp nhất?',
    'Khoảnh khắc nào trong quá khứ khiến bạn nhận ra mình đã yêu người ấy thật lòng?',
    'Nếu chỉ được chọn một điều, bạn thích nhất điểm gì trên khuôn mặt của người ấy?',
    'Bài hát nào mỗi lần nghe đều khiến bạn nhớ đến đối phương ngay lập tức?',
    'Một thói quen nhỏ cực kỳ đáng yêu của người ấy mà bạn không bao giờ muốn họ thay đổi?',
    'Một chuyến đi mà bạn nhất định muốn cùng người ấy thực hiện trong đời?',
    'Lần gần đây nhất đối phương làm bạn bật cười hạnh phúc là khi nào?',
    'Nếu có một siêu năng lực dành riêng cho tình yêu, bạn muốn có khả năng gì?',
    'Món ăn nào bạn muốn tự tay nấu cho người ấy thưởng thức nhất?',
    'Lời nhắn nhủ ngọt ngào nhất bạn muốn gửi tới người ấy trước khi đi ngủ hôm nay?',
    'Điều đầu tiên bạn nghĩ về đối phương khi vừa thức dậy sáng nay là gì?',
    'Kỷ niệm hẹn hò nào giữa hai người khiến tim bạn rung động nhất?',
    'Trang phục hoặc phong cách nào của người ấy khiến bạn thấy cuốn hút nhất?',
    'Khi bạn mệt mỏi, hành động nào của người ấy làm bạn thấy được dỗ dành nhất?',
    'Một điều bí mật nhỏ mà bạn chưa từng kể nhưng hôm nay muốn chia sẻ với người ấy?',
    'Bạn muốn hai đứa mình cùng nhau già đi ở một nơi như thế nào?',
    'Mùi hương hoặc cái ôm nào của người ấy làm bạn nhớ mãi không quên?',
    'Nếu được tặng người ấy một món quà bất ngờ ngay lúc này, bạn sẽ chọn gì?',
    'Một câu nói của người ấy từng làm bạn xúc động đến rưng rưng?',
    'Điều gì ở hai bạn mà bạn cảm thấy hòa hợp và thấu hiểu nhau nhất?',
    'Một trò đùa ngốc nghếch mà chỉ hai đứa mình mới hiểu và cười với nhau?',
    'Nếu ngày mai là ngày tận thế, bạn muốn cùng người ấy làm điều gì cuối cùng?',
    'Biệt danh đáng yêu nhất mà bạn muốn gọi người ấy trong không gian riêng?',
    'Khi nhìn vào mắt người ấy, cảm xúc rõ ràng nhất trong bạn là gì?',
    'Bạn mong ước tình yêu của chúng mình sẽ đạt được cột mốc nào tiếp theo?',
    'Một góc quán quen hoặc địa điểm mà bạn chỉ muốn đi cùng người ấy?',
    'Điều ngốc nghếch ngọt ngào nhất mà bạn từng làm vì người ấy?',
    'Một lời hứa chân thành mà bạn muốn giữ trọn vẹn với đối phương?',
    'Người ấy đã giúp bạn thay đổi và trở nên tốt hơn ở điểm nào?',
    'Cái nắm tay nào giữa hai người làm bạn thấy an tâm và vững chãi nhất?',
    'Nếu quay ngược thời gian về ngày đầu gặp gỡ, bạn sẽ nói gì với người ấy?',
    'Hành động bất ngờ nào của người ấy từng khiến tim bạn lỡ nhịp?',
    'Một ước mơ tương lai mà trong đó chắc chắn phải có hình bóng của người ấy?',
    'Khi người ấy giận dỗi, cách làm hòa nào bạn thấy dễ thương và hiệu quả nhất?',
    'Ba từ hoàn hảo nhất để miêu tả vị trí của người ấy trong trái tim bạn?',
    'Một bộ phim mà bạn muốn hai đứa cùng cuộn tròn trong chăn xem lại lần nữa?',
    'Cảm giác khi được tựa đầu vào vai người ấy giống như điều gì?',
    'Bạn trân trọng điều gì nhất ở cách người ấy đối xử với bạn mỗi ngày?',
    'Nếu được viết một bức thư gửi cho hai đứa ở 10 năm sau, bạn muốn viết gì?',
    'Bao nhiêu cái ôm và nụ hôn mỗi ngày là đủ với bạn? Hay là không bao giờ đủ?',
    'Giữa hai đứa mình, ai là người hay dỗi hơn và ai luôn xuống nước làm hòa trước?',
    'Món trà sữa hay đồ ăn vặt nào chỉ cần mua tới là người ấy hết mệt ngay lập tức?',
    'Nếu đổi vai cho nhau sống 1 ngày, điều đầu tiên bạn muốn làm trong cơ thể người ấy là gì?',
    'Bức ảnh chung nào của hai đứa mà bạn hay mở ra ngắm lén nhất?',
    'Khoảnh khắc nào khiến bạn thấy người ấy "ngầu" hoặc "đáng yêu xỉu" bất ngờ?',
    'Nếu hai đứa cùng mở một quán cà phê nhỏ, bạn muốn đặt tên quán là gì?',
    'Kỷ niệm đi chơi nào dù hơi "bất ổn" nhưng nhắc lại vẫn cười muốn xỉu?',
    'Điều nhỏ xíu nào người ấy làm cho bạn nhưng khiến bạn nhớ mãi tới tận bây giờ?',
    'Nếu được chọn 1 loài thú cưng giống tính cách người ấy nhất, bạn chọn con gì?',
    'Một thói quen buổi tối mà bạn mong hai đứa sẽ làm cùng nhau mỗi ngày?',
    'Giữa đi biển đón bình minh và lên Đà Lạt săn mây, bạn muốn kéo người ấy đi đâu trước?',
    'Khi xa nhau vài ngày, điều gì của người ấy làm bạn thấy nhớ cồn cào nhất?',
    'Bạn thích được người ấy khen câu nào nhất mà ngại không dám nói ra?',
    'Nếu hai đứa lạc trên hoang đảo và chỉ mang 3 thứ (ngoài nhau), bạn mang gì?',
    'Lần đầu tiên hai đứa nắm tay nhau, trong đầu bạn lúc đó đang nghĩ gì?',
    'Có món ăn nào người ấy mê tít mà bạn ăn cùng dần dần cũng nghiện luôn không?',
    'Một câu nói quen miệng của người ấy mà giờ bạn cũng bị lây theo?',
    'Nếu được quay một vlog 1 ngày hẹn hò hoàn hảo, lịch trình từ sáng tới tối sẽ ra sao?',
    'Điều gì khiến bạn cảm thấy cực kỳ an toàn khi ở bên cạnh người ấy?',
    'Màu sắc nào bạn thấy hợp với người ấy nhất — giống như "màu đại diện" của họ vậy?',
    'Khi nào bạn cảm thấy tự hào nhất khi giới thiệu người ấy với bạn bè?',
    'Một điều ước nhỏ cho tụi mình trong tháng tới là gì?',
    'Nếu người ấy bỗng biến thành bé mèo nhỏ 1 ngày, bạn sẽ cưng chiều như thế nào?',
    'Một bài học đẹp nhất mà tình yêu này đã dạy cho bạn?',
    'Trong mắt bạn, nụ cười của người ấy đẹp nhất vào lúc nào?',
    'Bạn thích kiểu hẹn hò bất ngờ hay hai đứa cùng nhau lên kế hoạch tỉ mỉ?',
    'Có địa điểm nào hai đứa từng đi qua và bạn muốn quay lại chụp đúng tấm ảnh ngày xưa không?',
    'Nếu tặng người ấy một giải thưởng Oscar năm nay, bạn sẽ trao giải gì?',
    'Điều gì khiến bạn muốn ôm chặt người ấy thật lâu ngay lúc này?',
    'Khi hai đứa im lặng ngồi cạnh nhau không nói gì, bạn thường nghĩ đến điều gì?',
    'Món quà handmade hoặc kỷ vật nào từ người ấy bạn giữ kỹ nhất?',
    'Nếu hai đứa có một mật khẩu bí mật chỉ 2 người biết, bạn chọn từ gì?',
    'Ai là người ngủ nướng hơn và ai là người hay thức khuya nhắn tin hơn?',
    'Một lời cảm ơn chân thành hôm nay bạn muốn nói với người ấy?',
    'Bạn mong kỷ niệm 1 năm / lần tới hai đứa sẽ làm điều gì thật đặc biệt?',
    'Nếu phải mô tả chuyện tình tụi mình bằng tên một bộ phim, bạn đặt tên là gì?',
    'Hành động tinh tế nào của người ấy làm bạn "đổ đứ đừ" thêm lần nữa?',
    'Một nơi bình yên bạn luôn muốn dẫn người ấy tới mỗi khi cả hai áp lực?',
    'Điều gì ở bản thân mà bạn thấy chỉ có người ấy mới hiểu và chiều được?',
    'Nếu bây giờ có vé đi bất cứ đâu miễn phí cuối tuần này, bạn muốn đi đâu cùng người ấy?',
    'Một điều cực kỳ dễ thương mà bạn muốn hai đứa cùng học hoặc thử cùng nhau?',
    'Giây phút nào trong ngày bạn mong nhận được tin nhắn từ người ấy nhất?',
    'Nếu ghép 2 cái tên tụi mình thành 1 biệt danh đội siêu cute, nó sẽ là gì?',
    'Khi nào bạn nhận ra người ấy không chỉ là người yêu mà còn là tri kỷ của mình?',
    'Có lời chúc ngọt ngào nào bạn muốn gửi cho "tụi mình" của tuần mới không?',
    'Một hành động nhỏ bạn muốn hứa sẽ làm nhiều hơn cho người ấy từ hôm nay?'
];

function getVietnamDateString() {
    const now = new Date();
    const vnTime = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
    const y = vnTime.getFullYear();
    const m = String(vnTime.getMonth() + 1).padStart(2, '0');
    const d = String(vnTime.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function getQuestionForDate(dateStr) {
    const parts = dateStr.split('-');
    const day = parseInt(parts[2], 10) || 1;
    const month = parseInt(parts[1], 10) || 1;
    const dayOfYear = (month - 1) * 31 + day;
    const index = Math.abs(dayOfYear) % ROMANTIC_QUESTIONS.length;
    return ROMANTIC_QUESTIONS[index];
}

// ── GET /api/couple/daily-qa ──────────────────────────────────
async function getTodayQa(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const userAId = req.coupleRoom.user_a_id ?? req.coupleRoom.userAId;
        const userBId = req.coupleRoom.user_b_id ?? req.coupleRoom.userBId;
        const todayStr = getVietnamDateString();
        const defaultQuestion = getQuestionForDate(todayStr);

        let result = await query(
            `SELECT * FROM daily_couple_qa 
             WHERE couple_room_id = $1 AND qa_date = $2`,
            [roomId, todayStr]
        );

        let row;
        if (!result.rows.length) {
            const insertResult = await query(
                `INSERT INTO daily_couple_qa 
                 (id, couple_room_id, qa_date, question_text, user_a_id, user_b_id, is_unlocked)
                 VALUES ($1, $2, $3, $4, $5, $6, FALSE)
                 ON CONFLICT (couple_room_id, qa_date) 
                 DO UPDATE SET question_text = EXCLUDED.question_text
                 RETURNING *`,
                [uuidv4(), roomId, todayStr, defaultQuestion, userAId, userBId]
            );
            row = insertResult.rows[0];
        } else {
            row = result.rows[0];
        }

        const isUserA = (userId === row.user_a_id);
        const myAnswer = isUserA ? row.user_a_answer : row.user_b_answer;
        const myAnsweredAt = isUserA ? row.user_a_answered_at : row.user_b_answered_at;
        const partnerAnswerRaw = isUserA ? row.user_b_answer : row.user_a_answer;
        const partnerAnsweredAtRaw = isUserA ? row.user_b_answered_at : row.user_a_answered_at;

        const partnerAnswered = partnerAnswerRaw != null && partnerAnswerRaw.trim().length > 0;
        const myAnswered = myAnswer != null && myAnswer.trim().length > 0;
        const isUnlocked = row.is_unlocked === true || (myAnswered && partnerAnswered);

        // BẢO MẬT DUAL UNLOCK: Chỉ gửi partner_answer khi isUnlocked = true
        res.json({
            id: row.id,
            qa_date: row.qa_date,
            question_text: row.question_text,
            is_unlocked: isUnlocked,
            my_answered: myAnswered,
            my_answer: myAnswer || null,
            my_answered_at: myAnsweredAt || null,
            partner_answered: partnerAnswered,
            partner_answer: isUnlocked ? (partnerAnswerRaw || null) : null,
            partner_answered_at: isUnlocked ? (partnerAnsweredAtRaw || null) : null,
            reactions: Array.isArray(row.reactions) ? row.reactions : [],
        });
    } catch (err) {
        next(err);
    }
}

// ── POST /api/couple/daily-qa/answer ──────────────────────────
async function submitAnswer(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const userAId = req.coupleRoom.user_a_id ?? req.coupleRoom.userAId;
        const userBId = req.coupleRoom.user_b_id ?? req.coupleRoom.userBId;
        const { answer } = req.body;

        const sanitized = (typeof answer === 'string') ? answer.trim() : '';
        if (!sanitized) {
            return res.status(400).json({ error: 'Câu trả lời không được để trống' });
        }

        const todayStr = getVietnamDateString();
        const defaultQuestion = getQuestionForDate(todayStr);
        const partnerId = (userId === userAId) ? userBId : userAId;

        // Upsert row first
        await query(
            `INSERT INTO daily_couple_qa 
             (id, couple_room_id, qa_date, question_text, user_a_id, user_b_id, is_unlocked)
             VALUES ($1, $2, $3, $4, $5, $6, FALSE)
             ON CONFLICT (couple_room_id, qa_date) DO NOTHING`,
            [uuidv4(), roomId, todayStr, defaultQuestion, userAId, userBId]
        );

        // Update answer
        const isUserA = (userId === userAId);
        const answerColumn = isUserA ? 'user_a_answer' : 'user_b_answer';
        const answeredAtColumn = isUserA ? 'user_a_answered_at' : 'user_b_answered_at';
        const partnerAnswerColumn = isUserA ? 'user_b_answer' : 'user_a_answer';

        const updateResult = await query(
            `UPDATE daily_couple_qa
             SET ${answerColumn} = $1,
                 ${answeredAtColumn} = NOW(),
                 updated_at = NOW()
             WHERE couple_room_id = $2 AND qa_date = $3
             RETURNING *`,
            [sanitized, roomId, todayStr]
        );

        let row = updateResult.rows[0];
        const partnerAnswerRaw = row[partnerAnswerColumn];
        const partnerAnswered = partnerAnswerRaw != null && partnerAnswerRaw.trim().length > 0;
        const bothAnswered = partnerAnswered && sanitized.length > 0;

        const io = getIO();

        if (bothAnswered && !row.is_unlocked) {
            // Cả hai đã hoàn thành -> MỞ KHÓA SONG HÀNH
            const unlockRes = await query(
                `UPDATE daily_couple_qa
                 SET is_unlocked = TRUE, updated_at = NOW()
                 WHERE couple_room_id = $1 AND qa_date = $2
                 RETURNING *`,
                [roomId, todayStr]
            );
            row = unlockRes.rows[0];

            if (io) {
                io.to(`room:${roomId}`).emit('daily_qa:unlocked', {
                    qa_date: todayStr,
                    question_text: row.question_text,
                    user_a_answer: row.user_a_answer,
                    user_b_answer: row.user_b_answer,
                    user_a_answered_at: row.user_a_answered_at,
                    user_b_answered_at: row.user_b_answered_at,
                    is_unlocked: true,
                });
            }

            // Gửi FCM chúc mừng tới đối phương
            (async () => {
                try {
                    const partnerUserRes = await query(
                        `SELECT fcm_token, display_name FROM users WHERE id = $1`,
                        [partnerId]
                    );
                    if (partnerUserRes.rows.length && partnerUserRes.rows[0].fcm_token) {
                        await sendPushNotification({
                            token: partnerUserRes.rows[0].fcm_token,
                            title: '✨ Bí mật câu hỏi hôm nay đã mở khóa!',
                            body: 'Cả hai bạn đã cùng trả lời! Chạm vào để cùng xem bí mật của nhau 💕',
                            data: { type: 'DAILY_QA_UNLOCKED' },
                        });
                    }
                } catch (pushErr) {
                    logger.warn(`[DailyQA] Push unlock failed: ${pushErr.message}`);
                }
            })();
        } else if (!bothAnswered) {
            // Đối phương chưa trả lời -> Thông báo kích thích tò mò
            if (io) {
                io.to(`user:${partnerId}`).emit('daily_qa:partner_answered', {
                    qa_date: todayStr,
                    partner_name: req.dbUser.display_name,
                });
            }

            (async () => {
                try {
                    const partnerUserRes = await query(
                        `SELECT fcm_token, display_name FROM users WHERE id = $1`,
                        [partnerId]
                    );
                    if (partnerUserRes.rows.length && partnerUserRes.rows[0].fcm_token) {
                        await sendPushNotification({
                            token: partnerUserRes.rows[0].fcm_token,
                            title: '💌 Người ấy đã trả lời câu hỏi đôi!',
                            body: `${req.dbUser.display_name} đang chờ bạn trả lời để cùng mở khóa bí mật nhé 🔒`,
                            data: { type: 'DAILY_QA_PARTNER_ANSWERED' },
                        });
                    }
                } catch (pushErr) {
                    logger.warn(`[DailyQA] Push waiting failed: ${pushErr.message}`);
                }
            })();
        }

        const isUnlocked = row.is_unlocked === true;
        res.json({
            success: true,
            id: row.id,
            qa_date: row.qa_date,
            question_text: row.question_text,
            is_unlocked: isUnlocked,
            my_answered: true,
            my_answer: sanitized,
            my_answered_at: row[answeredAtColumn],
            partner_answered: partnerAnswered,
            partner_answer: isUnlocked ? partnerAnswerRaw : null,
            partner_answered_at: isUnlocked ? row[isUserA ? 'user_b_answered_at' : 'user_a_answered_at'] : null,
        });
    } catch (err) {
        next(err);
    }
}

// ── GET /api/couple/daily-qa/history ──────────────────────────
async function getQaHistory(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const limit = Math.min(60, Math.max(1, parseInt(req.query.limit, 10) || 30));

        const result = await query(
            `SELECT * FROM daily_couple_qa
             WHERE couple_room_id = $1 AND is_unlocked = TRUE
             ORDER BY qa_date DESC
             LIMIT $2`,
            [roomId, limit]
        );

        const entries = result.rows.map((row) => {
            const isUserA = userId === row.user_a_id;
            return {
                id: row.id,
                qa_date: row.qa_date,
                question_text: row.question_text,
                is_unlocked: true,
                my_answered: true,
                my_answer: isUserA ? row.user_a_answer : row.user_b_answer,
                my_answered_at: isUserA ? row.user_a_answered_at : row.user_b_answered_at,
                partner_answered: true,
                partner_answer: isUserA ? row.user_b_answer : row.user_a_answer,
                partner_answered_at: isUserA ? row.user_b_answered_at : row.user_a_answered_at,
                reactions: Array.isArray(row.reactions) ? row.reactions : [],
            };
        });

        // Return BOTH `entries` and `history` keys so all clients parse cleanly!
        res.json({ entries, history: entries });
    } catch (err) {
        next(err);
    }
}

// ── POST /api/couple/daily-qa/remind ──────────────────────────
async function remindPartner(req, res, next) {
    try {
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const senderName = req.dbUser.display_name || 'Người ấy';
        const partnerId = (userId === req.coupleRoom.user_a_id)
            ? req.coupleRoom.user_b_id
            : req.coupleRoom.user_a_id;

        const io = getIO();
        if (io && partnerId) {
            io.to(`user:${partnerId}`).emit('daily_qa:partner_answered', {
                qa_date: getVietnamDateString(),
                partner_name: senderName,
                is_reminder: true,
            });
        }

        if (partnerId) {
            const partnerRes = await query('SELECT fcm_token FROM users WHERE id = $1', [partnerId]);
            if (partnerRes.rows[0]?.fcm_token) {
                await sendPushNotification({
                    token: partnerRes.rows[0].fcm_token,
                    title: `💌 ${senderName} đang chờ bạn mở khóa Hỏi Đáp!`,
                    body: 'Vào trả lời câu hỏi hôm nay để xem bí mật của nhau nhé ✨',
                    data: { type: 'DAILY_QA_PARTNER_ANSWERED' },
                });
            }
        }
        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// ── POST /api/couple/daily-qa/:id/react ───────────────────────
async function reactToQa(req, res, next) {
    try {
        const { id } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const displayName = req.dbUser.display_name || 'Người ấy';
        const emoji = String(req.body.emoji || '').trim().slice(0, 12);

        const cur = await query(
            'SELECT id, reactions FROM daily_couple_qa WHERE id = $1 AND couple_room_id = $2',
            [id, roomId]
        );
        if (!cur.rows.length) {
            return res.status(404).json({ error: 'Q&A entry not found' });
        }

        const existing = Array.isArray(cur.rows[0].reactions) ? cur.rows[0].reactions : [];
        const filtered = existing.filter((r) => r && r.userId !== userId);
        const nextReactions = [
            ...filtered,
            { userId, displayName, emoji, createdAt: new Date().toISOString() },
        ];

        await query(
            'UPDATE daily_couple_qa SET reactions = $2::jsonb, updated_at = NOW() WHERE id = $1',
            [id, JSON.stringify(nextReactions)]
        );

        const io = getIO();
        if (io) {
            io.to(`room:${roomId}`).except(`user:${userId}`).emit('daily_qa:reaction', {
                id,
                reactions: nextReactions,
                actorName: displayName,
                emoji,
            });
        }

        res.json({ success: true, id, reactions: nextReactions });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    getTodayQa,
    getQaHistory,
    submitAnswer,
    remindPartner,
    reactToQa,
};
