const cron = require('node-cron');
const { getPool } = require('../config/database');
const { sendPushNotification } = require('../config/firebase');
const logger = require('../config/logger');
const {
    ensurePeriodTables,
    buildPeriodSnapshot,
    getLocalTodayYMD,
    diffDaysYMD,
    addDaysYMD,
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
        return res.rowCount > 0 ? (res.rows[0]?.id || true) : false;
    } catch (_) {
        return false;
    }
}

async function releaseDispatchClaim(pool, claimId, roomId, recipientId, kind, targetDate) {
    try {
        if (claimId && typeof claimId === 'string') {
            await pool.query(`DELETE FROM couple_period_reminder_dispatches WHERE id = $1`, [claimId]);
        } else {
            await pool.query(
                `DELETE FROM couple_period_reminder_dispatches
                 WHERE couple_room_id = $1 AND recipient_user_id = $2 AND reminder_kind = $3 AND target_date = $4`,
                [roomId, recipientId, kind, targetDate]
            );
        }
    } catch (err) {
        logger.warn('[PeriodReminder] Failed to release dispatch claim:', err.message);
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
                cps.partner_local_reminders_valid_until,
                cps.hormonal_contraception,
                cps.discreet_notifications,
                cps.partner_discreet_notifications,
                cps.is_irregular, cps.late_snooze_until::text as late_snooze_until,
                cr.user_a_id, cr.user_b_id,
                ua.fcm_token AS user_a_fcm, ua.display_name AS user_a_name, ua.gender AS user_a_gender,
                ub.fcm_token AS user_b_fcm, ub.display_name AS user_b_name, ub.gender AS user_b_gender
         FROM couple_period_settings cps
         JOIN couple_rooms cr ON cr.id = cps.couple_room_id
         JOIN users ua ON ua.id = cr.user_a_id
         LEFT JOIN users ub ON ub.id = cr.user_b_id
         WHERE cr.status = 'active'
           AND cps.last_period_date IS NOT NULL
           AND (cps.reminder_enabled = TRUE OR cps.reminder_partner_before = TRUE)`
    );

    for (const row of roomsRes.rows) {
        const tzOffset = row.tz_offset_minutes ?? 420;
        const targetHour = row.reminder_hour ?? 9;
        if (getLocalHour(tzOffset, now) !== targetHour) {
            continue;
        }

        // Never blindly fall back to user_a_id (could send female reminders to male partner!)
        let femaleId = row.female_user_id || null;
        if (!femaleId) {
            const aIsFemale = row.user_a_gender === 'female';
            const bIsFemale = row.user_b_gender === 'female';
            if (aIsFemale && !bIsFemale) femaleId = row.user_a_id;
            else if (bIsFemale && !aIsFemale) femaleId = row.user_b_id;
        }
        if (!femaleId) {
            continue;
        }

        const partnerId = femaleId === row.user_a_id ? row.user_b_id : row.user_a_id;
        const femaleToken = femaleId === row.user_a_id ? row.user_a_fcm : row.user_b_fcm;
        const partnerToken = femaleId === row.user_a_id ? row.user_b_fcm : row.user_a_fcm;
        const femaleName = (femaleId === row.user_a_id ? row.user_a_name : row.user_b_name) || 'Người thương';

        const todayYmd = getLocalTodayYMD(tzOffset, now);
        let snapshot;
        try {
            snapshot = await buildPeriodSnapshot(pool, row.couple_room_id, femaleId, tzOffset, todayYmd, { forCron: true });
        } catch (err) {
            logger.warn(`[PeriodCron] Snapshot failed for room ${row.couple_room_id}: ${err.message}`);
            continue;
        }
        if (!snapshot || !snapshot.configured || snapshot.pregnancyPending) continue;

        const daysBefore = row.reminder_days_before ?? 2;
        const hormonalContraception = Boolean(row.hormonal_contraception);
        const femaleDiscreet = Boolean(row.discreet_notifications);
        const partnerDiscreet = Boolean(row.partner_discreet_notifications);

        // 1. Female Reminders (Local-First fallback ONLY when local_reminders_valid_until IS NULL or expired!)
        const validUntilMs = row.local_reminders_valid_until
            ? new Date(row.local_reminders_valid_until).getTime()
            : NaN;
        const needsServerFallback = !Number.isFinite(validUntilMs) || now.getTime() > validUntilMs;
        if (row.reminder_enabled !== false && needsServerFallback && femaleToken && femaleId) {
            const pushes = [];
            if (snapshot.daysUntilNext === daysBefore && snapshot.nextPeriodDate) {
                pushes.push({
                    kind: 'period_soon',
                    targetDate: snapshot.nextPeriodDate,
                    type: 'PERIOD_REMINDER',
                    title: femaleDiscreet
                        ? 'LOVE+ · Nhắc nhẹ chăm sóc bản thân'
                        : `Còn ${daysBefore} ngày nữa là tới kỳ`,
                    body: femaleDiscreet
                        ? 'Mở app xem một gợi ý dịu dàng cho những ngày sắp tới nhé'
                        : 'Chuẩn bị sẵn đồ dùng cần thiết và giữ ấm cơ thể nha!',
                });
            }
            if (snapshot.daysLate === 0 && snapshot.daysUntilNext === 0 && snapshot.nextPeriodDate && !snapshot.isPeriodToday) {
                pushes.push({
                    kind: 'period_today',
                    targetDate: snapshot.nextPeriodDate,
                    type: 'PERIOD_REMINDER',
                    title: femaleDiscreet
                        ? 'LOVE+ · Chăm sóc nhẹ nhàng hôm nay'
                        : 'Hôm nay là ngày dự kiến đến kỳ',
                    body: femaleDiscreet
                        ? 'Ghé LOVE+ cập nhật trạng thái hôm nay nếu có thay đổi nhé'
                        : 'Nếu đã bắt đầu kỳ, mở LOVE+ đánh dấu ngày đầu để lịch luôn chuẩn xác nhé!',
                });
            }
            const isLateSnoozed = Boolean(
                row.late_snooze_until && todayYmd <= String(row.late_snooze_until).slice(0, 10)
            );
            // Measure late days relative to the end of the flexible expected window so irregular/variable cycles still receive gentle check-ins
            const expectedWindowGrace = snapshot.isIrregular
                ? Math.max(4, Math.ceil(snapshot.cycleStats?.stdDev || 0))
                : ((snapshot.cycleStats?.stdDev || 0) >= 1.0 ? Math.ceil(snapshot.cycleStats.stdDev) : 0);
            const lateBeyondWindow = (snapshot.daysLate || 0) - expectedWindowGrace;
            if (!isLateSnoozed && row.reminder_late !== false && snapshot.status === 'late' && (lateBeyondWindow === 1 || lateBeyondWindow === 3)) {
                pushes.push({
                    kind: `period_late_${lateBeyondWindow}`,
                    targetDate: todayYmd,
                    type: 'PERIOD_LATE',
                    title: femaleDiscreet
                        ? 'LOVE+ · Hỏi thăm nhẹ ngày mới'
                        : `Kỳ của bạn đang trễ ${snapshot.daysLate} ngày`,
                    body: femaleDiscreet
                        ? 'Dành chút thời gian nghỉ ngơi và cập nhật nhật ký trên LOVE+ nhé'
                        : 'Nếu đã có kinh thì cập nhật lại ngày nhé, hoặc nghỉ ngơi thư giãn nhiều hơn!',
                });
            }
            if (!hormonalContraception && row.reminder_ovulation !== false && snapshot.ovulationDate) {
                const daysToOvul = diffDaysYMD(todayYmd, snapshot.ovulationDate);
                const fertileStartYmd = (snapshot.lastPeriodDate && snapshot.fertileWindowStart > 0)
                    ? addDaysYMD(snapshot.lastPeriodDate, snapshot.fertileWindowStart - 1)
                    : addDaysYMD(snapshot.ovulationDate, -5);
                if (fertileStartYmd && todayYmd === fertileStartYmd) {
                    pushes.push({
                        kind: 'ovulation_start',
                        targetDate: snapshot.ovulationDate,
                        type: 'PERIOD_OVULATION',
                        title: femaleDiscreet
                            ? 'LOVE+ · Nhịp sinh học tuần mới'
                            : 'Bắt đầu cửa sổ rụng trứng',
                        body: femaleDiscreet
                            ? 'Mở LOVE+ xem gợi ý chăm sóc bản thân cho hôm nay nhé'
                            : (snapshot.trackingGoal === 'avoid_pregnancy'
                                ? 'Từ hôm nay bước vào vùng dễ thụ thai, nhớ bảo vệ an toàn nhé!'
                                : 'Cơ thể đang tràn năng lượng bước vào cửa sổ rụng trứng của chu kỳ.'),
                    });
                } else if (daysToOvul === 0) {
                    pushes.push({
                        kind: 'ovulation_peak',
                        targetDate: snapshot.ovulationDate,
                        type: 'PERIOD_OVULATION',
                        title: femaleDiscreet
                            ? 'LOVE+ · Gợi ý năng lượng hôm nay'
                            : 'Hôm nay là ngày rụng trứng đỉnh điểm',
                        body: femaleDiscreet
                            ? 'Ghé LOVE+ xem thẻ chăm sóc dành riêng cho bạn hôm nay nhé'
                            : (snapshot.trackingGoal === 'conceive'
                                ? 'Khả năng thụ thai cao nhất trong chu kỳ (~33%). Chúc hai bạn thật nhiều niềm vui!'
                                : 'Năng lượng đạt đỉnh hôm nay! Chăm sóc bản thân thật tốt nhé.'),
                    });
                }
            }

            for (const p of pushes) {
                const claimId = await tryClaimDispatch(pool, row.couple_room_id, femaleId, p.kind, p.targetDate);
                if (claimId) {
                    let ok = false;
                    try {
                        ok = await sendPushNotification({
                            token: femaleToken,
                            title: p.title,
                            body: p.body,
                            data: { type: p.type, reminderKind: p.kind },
                        });
                    } catch (_) {
                        ok = false;
                    }
                    if (!ok) {
                        await releaseDispatchClaim(pool, claimId, row.couple_room_id, femaleId, p.kind, p.targetDate);
                    }
                }
            }
        }

        // 2. Partner Gentle Pre-Period Reminder (blocked when private OR partner local notifications are active!)
        const isPrivate = row.share_level === 'private' || Boolean(row.hidden_for_room);
        const partnerValidUntilMs = row.partner_local_reminders_valid_until
            ? new Date(row.partner_local_reminders_valid_until).getTime()
            : NaN;
        const partnerNeedsServerFallback = !Number.isFinite(partnerValidUntilMs) || now.getTime() > partnerValidUntilMs;
        if (
            partnerNeedsServerFallback &&
            !isPrivate &&
            row.reminder_partner_before !== false &&
            partnerId &&
            partnerToken &&
            snapshot.daysUntilNext === daysBefore &&
            snapshot.nextPeriodDate
        ) {
            const claimId = await tryClaimDispatch(
                pool,
                row.couple_room_id,
                partnerId,
                'partner_period_soon',
                snapshot.nextPeriodDate
            );
            if (claimId) {
                let ok = false;
                try {
                    ok = await sendPushNotification({
                        token: partnerToken,
                        title: partnerDiscreet
                            ? 'LOVE+ · Gợi ý nhỏ cho hôm nay'
                            : `Nhắc tinh tế: Còn ${daysBefore} ngày nữa tới kỳ của ${femaleName}`,
                        body: partnerDiscreet
                            ? 'Mở app để xem một lưu ý dịu dàng dành cho người thương nhé'
                            : 'Chuẩn bị sẵn trà gừng ấm hoặc món ngọt người ấy thích để ghi điểm nha!',
                        data: { type: 'PERIOD_REMINDER', reminderKind: 'partner_period_soon' },
                    });
                } catch (_) {
                    ok = false;
                }
                if (!ok) {
                    await releaseDispatchClaim(pool, claimId, row.couple_room_id, partnerId, 'partner_period_soon', snapshot.nextPeriodDate);
                }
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
