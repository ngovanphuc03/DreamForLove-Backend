const cron = require('node-cron');
const { getPool } = require('../config/database');
const { sendPushNotification } = require('../config/firebase');
const logger = require('../config/logger');
const {
    ensurePeriodTables,
    buildPeriodSnapshot,
    getLocalTodayYMD,
    diffDaysYMD,
} = require('../controllers/period.controller');

function getLocalHour(tzOffsetMinutes = 420, now = new Date()) {
    const parsed = parseInt(tzOffsetMinutes, 10);
    const safeOffset = Number.isNaN(parsed) ? 420 : Math.min(Math.max(parsed, -720), 840);
    const shifted = new Date(now.getTime() + safeOffset * 60000);
    return shifted.getUTCHours();
}

async function tryClaimDispatch(pool, roomId, recipientId, kind, targetDate) {
    try {
        const res = await pool.query(
            `INSERT INTO couple_period_reminder_dispatches
             (couple_room_id, recipient_user_id, reminder_kind, target_date)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (couple_room_id, recipient_user_id, reminder_kind, target_date) DO NOTHING
             RETURNING id`,
            [roomId, recipientId, kind, targetDate]
        );
        return res.rowCount > 0;
    } catch (_) {
        return false;
    }
}

async function runPeriodReminderSweep(now = new Date()) {
    const pool = getPool();
    await ensurePeriodTables(pool);
    const roomsRes = await pool.query(
        `SELECT cps.couple_room_id, cps.female_user_id, cps.tz_offset_minutes,
                cps.share_level, cps.hidden_for_room,
                cps.reminder_enabled, cps.reminder_days_before, cps.reminder_ovulation,
                cps.reminder_late, cps.reminder_partner_before, cps.reminder_hour,
                cps.local_reminders_valid_until,
                cps.is_irregular, cps.late_snooze_until::text as late_snooze_until,
                cr.user_a_id, cr.user_b_id,
                ua.fcm_token AS user_a_fcm, ua.display_name AS user_a_name,
                ub.fcm_token AS user_b_fcm, ub.display_name AS user_b_name
         FROM couple_period_settings cps
         JOIN couple_rooms cr ON cr.id = cps.couple_room_id
         JOIN users ua ON ua.id = cr.user_a_id
         LEFT JOIN users ub ON ub.id = cr.user_b_id
         WHERE cr.status = 'active'
           AND cps.last_period_date IS NOT NULL
           AND cps.reminder_enabled = TRUE`
    );

    for (const row of roomsRes.rows) {
        const tzOffset = row.tz_offset_minutes ?? 420;
        const targetHour = row.reminder_hour ?? 9;
        if (getLocalHour(tzOffset, now) !== targetHour) {
            continue;
        }

        const femaleId = row.female_user_id || row.user_a_id;
        const partnerId = femaleId === row.user_a_id ? row.user_b_id : row.user_a_id;
        const femaleToken = femaleId === row.user_a_id ? row.user_a_fcm : row.user_b_fcm;
        const partnerToken = femaleId === row.user_a_id ? row.user_b_fcm : row.user_a_fcm;
        const femaleName = (femaleId === row.user_a_id ? row.user_a_name : row.user_b_name) || 'Người thương';

        let snapshot;
        try {
            snapshot = await buildPeriodSnapshot(pool, row.couple_room_id, femaleId, tzOffset);
        } catch (err) {
            logger.warn(`[PeriodCron] Snapshot failed for room ${row.couple_room_id}: ${err.message}`);
            continue;
        }
        if (!snapshot || !snapshot.configured) continue;

        const todayYmd = getLocalTodayYMD(tzOffset, now);
        const daysBefore = row.reminder_days_before ?? 2;

        // 1. Female Reminders (Local-First fallback ONLY when local_reminders_valid_until IS NULL or expired!)
        const validUntilMs = row.local_reminders_valid_until
            ? new Date(row.local_reminders_valid_until).getTime()
            : NaN;
        const needsServerFallback = !Number.isFinite(validUntilMs) || now.getTime() > validUntilMs;
        if (needsServerFallback && femaleToken && femaleId) {
            const pushes = [];
            if (snapshot.daysUntilNext === daysBefore && snapshot.nextPeriodDate) {
                pushes.push({
                    kind: 'period_soon',
                    targetDate: snapshot.nextPeriodDate,
                    type: 'PERIOD_REMINDER',
                    title: `🌸 Còn ${daysBefore} ngày nữa là tới kỳ dâu`,
                    body: 'Chuẩn bị sẵn đồ dùng cần thiết và giữ ấm cơ thể nha!',
                });
            }
            if (snapshot.status === 'late' && snapshot.daysLate === 0 && snapshot.nextPeriodDate) {
                pushes.push({
                    kind: 'period_today',
                    targetDate: snapshot.nextPeriodDate,
                    type: 'PERIOD_REMINDER',
                    title: '🍓 Hôm nay là ngày dự kiến đến kỳ',
                    body: 'Nếu kỳ dâu đã ghé, mở LOVE+ đánh dấu ngày bắt đầu để lịch luôn chuẩn xác nhé!',
                });
            }
            const isLateSnoozed = Boolean(
                row.late_snooze_until && todayYmd <= String(row.late_snooze_until).slice(0, 10)
            );
            if (!isLateSnoozed && row.reminder_late !== false && snapshot.status === 'late' && (snapshot.daysLate === 1 || snapshot.daysLate === 3)) {
                pushes.push({
                    kind: `period_late_${snapshot.daysLate}`,
                    targetDate: todayYmd,
                    type: 'PERIOD_LATE',
                    title: `💭 Kỳ của em đang trễ ${snapshot.daysLate} ngày`,
                    body: 'Nếu đã có kinh thì cập nhật lại ngày nhé, hoặc nghỉ ngơi thư giãn nhiều hơn!',
                });
            }
            if (row.reminder_ovulation !== false && snapshot.ovulationDate) {
                const daysToOvul = diffDaysYMD(todayYmd, snapshot.ovulationDate);
                if (daysToOvul === 5) {
                    pushes.push({
                        kind: 'ovulation_start',
                        targetDate: snapshot.ovulationDate,
                        type: 'PERIOD_OVULATION',
                        title: '✨ Bắt đầu cửa sổ rụng trứng',
                        body: snapshot.trackingGoal === 'avoid_pregnancy'
                            ? 'Từ hôm nay bước vào vùng dễ thụ thai, nhớ bảo vệ an toàn nhé!'
                            : 'Cơ thể đang tràn năng lượng bước vào cửa sổ rụng trứng của chu kỳ.',
                    });
                } else if (daysToOvul === 0) {
                    pushes.push({
                        kind: 'ovulation_peak',
                        targetDate: snapshot.ovulationDate,
                        type: 'PERIOD_OVULATION',
                        title: '🌟 Hôm nay là ngày rụng trứng đỉnh điểm',
                        body: snapshot.trackingGoal === 'conceive'
                            ? 'Khả năng thụ thai cao nhất trong chu kỳ (~30%). Chúc hai bạn thật nhiều niềm vui!'
                            : 'Năng lượng đạt đỉnh hôm nay! Chăm sóc bản thân thật tốt nhé.',
                    });
                }
            }

            for (const p of pushes) {
                const claimed = await tryClaimDispatch(pool, row.couple_room_id, femaleId, p.kind, p.targetDate);
                if (claimed) {
                    await sendPushNotification({
                        token: femaleToken,
                        title: p.title,
                        body: p.body,
                        data: { type: p.type, reminderKind: p.kind },
                    }).catch(() => {});
                }
            }
        }

        // 2. Partner Gentle Pre-Period Reminder (strictly blocked when private / hidden!)
        const isPrivate = row.share_level === 'private' || Boolean(row.hidden_for_room);
        if (
            !isPrivate &&
            row.reminder_partner_before !== false &&
            partnerId &&
            partnerToken &&
            snapshot.daysUntilNext === daysBefore &&
            snapshot.nextPeriodDate
        ) {
            const claimed = await tryClaimDispatch(
                pool,
                row.couple_room_id,
                partnerId,
                'partner_period_soon',
                snapshot.nextPeriodDate
            );
            if (claimed) {
                await sendPushNotification({
                    token: partnerToken,
                    title: `💕 Nhắc tinh tế: Còn ${daysBefore} ngày nữa tới kỳ của ${femaleName}`,
                    body: 'Chuẩn bị sẵn trà gừng ấm hoặc món ngọt nàng thích để ghi điểm tuyệt đối nha!',
                    data: { type: 'PERIOD_REMINDER', reminderKind: 'partner_period_soon' },
                }).catch(() => {});
            }
        }
    }
}

function startPeriodReminderJob() {
    cron.schedule('*/30 * * * *', async () => {
        try {
            await runPeriodReminderSweep(new Date());
        } catch (err) {
            if (process.env.NODE_ENV !== 'production' && err.code === 'ECONNREFUSED') {
                return;
            }
            logger.error(`[PeriodCron] Sweep failed: ${err.message}`);
        }
    });
    logger.info('[Cron] Period & care reminder job scheduled (every 30 mins).');
}

module.exports = { startPeriodReminderJob, runPeriodReminderSweep, getLocalHour };
