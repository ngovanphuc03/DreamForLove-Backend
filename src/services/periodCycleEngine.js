'use strict';

/**
 * Pure, deterministic menstrual cycle engine (Beyond-Flo).
 *
 * Zero DB or I/O side effects so every edge case (idempotency, single-day
 * forgotten logs, manual ends, midcycle prompts, multi-surge LH, personal
 * luteal learning, Wilcox 1995 curve, prediction window, unified timeline)
 * can be exhaustively verified without Postgres.
 */

const PERIOD_THRESHOLDS = Object.freeze({
    // Storage range for FIGO 2018 & history (never discard oligomenorrhea/polymenorrhea!)
    STORE_MIN_CYCLE: 15,
    STORE_MAX_CYCLE: 120,
    // Outlier-filtered range for weighted average prediction only
    PREDICT_MIN_CYCLE: 21,
    PREDICT_MAX_CYCLE: 45,
    // Flow clustering & manual end guard
    MERGE_MAX_GAP_DAYS: 3, // dateB - dateA <= 3 (allows up to 2 blank days inside a period)
    MAX_PERIOD_DURATION: 14,
    AUTO_EXTEND_MAX_DAY: 5,
    REOPEN_MAX_DAY: 10, // i = 6..10 -> prompt extend vs midcycle
    MIDCYCLE_ONLY_MAX_DAY: 15, // i = 11..15 -> prompt midcycle vs extend (NO new_cycle: prev len <= 14)
    EARLY_CYCLE_MAX_DAY: 18, // i = 16..18 -> prompt new_cycle / midcycle / extend (prev len >= 15)
    AUTO_NEW_CYCLE_MIN_DAY: 19, // i >= 19 -> auto new cycle
    OPEN_WINDOW_DAYS: 2, // latest flow in [today-2 .. today] without manual end stays open
    // Personal luteal phase learning
    LUTEAL_MIN: 10,
    LUTEAL_MAX: 17,
    LUTEAL_DEFAULT: 14,
    LUTEAL_MIN_SAMPLES: 3,
    // LH multi-surge grouping
    LH_SURGE_MAX_GAP_DAYS: 3,
});

function clampInt(val, min, max, fallback) {
    const parsed = parseInt(val, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
}

function normalizeYMD(raw) {
    if (!raw) return null;
    if (raw instanceof Date) {
        if (Number.isNaN(raw.getTime())) return null;
        return `${raw.getFullYear()}-${String(raw.getMonth() + 1).padStart(2, '0')}-${String(raw.getDate()).padStart(2, '0')}`;
    }
    const str = String(raw).trim();
    const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) return `${match[1]}-${match[2]}-${match[3]}`;
    const d = new Date(str);
    if (Number.isNaN(d.getTime())) return null;
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function ymdToUtcMs(ymd) {
    const clean = normalizeYMD(ymd);
    if (!clean) return NaN;
    const [y, m, d] = clean.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
}

function diffDaysYMD(fromYmd, toYmd) {
    const a = ymdToUtcMs(fromYmd);
    const b = ymdToUtcMs(toYmd);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    return Math.round((b - a) / 86400000);
}

function addDaysYMD(ymd, days) {
    const ms = ymdToUtcMs(ymd);
    if (!Number.isFinite(ms)) return null;
    const dt = new Date(ms + days * 86400000);
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Wilcox et al. (1995, NEJM) daily probability of conception by day relative to ovulation (O).
 * Fertile window is the 6-day span ending on ovulation day (O-5 .. O); O+1 drops sharply to ~2%.
 */
function wilcoxFertilityForOffset(offsetFromOvulation) {
    switch (offsetFromOvulation) {
        case -5:
            return { fertility: 'medium', fertilityChancePercent: 10, fertilityLabel: 'Trung bình (~10% xác suất)' };
        case -4:
            return { fertility: 'medium', fertilityChancePercent: 16, fertilityLabel: 'Trung bình (~16% xác suất)' };
        case -3:
            return { fertility: 'high', fertilityChancePercent: 20, fertilityLabel: 'CAO (~20% xác suất)' };
        case -2:
            return { fertility: 'peak', fertilityChancePercent: 28, fertilityLabel: 'RẤT CAO ⭐ (~28% xác suất)' };
        case -1:
            return { fertility: 'peak', fertilityChancePercent: 31, fertilityLabel: 'RẤT CAO ⭐ (~31% xác suất)' };
        case 0:
            return { fertility: 'peak', fertilityChancePercent: 33, fertilityLabel: 'ĐỈNH ĐIỂM ⭐ (~33% xác suất)' };
        case 1:
            return { fertility: 'low', fertilityChancePercent: 2, fertilityLabel: 'Rất thấp (~2% hậu rụng trứng)' };
        default:
            return { fertility: 'low', fertilityChancePercent: 3, fertilityLabel: 'Thấp (Vùng an toàn)' };
    }
}

/**
 * Pure classification of a candidate bleeding day against the active cycle start.
 * Implements Plan v2 Table 2.3 (amended):
 *   i = 1..5 (open)  -> auto extend
 *   gap <= 3 & <= 14 -> auto extend (unless manually closed and i >= 6)
 *   i = 6..10        -> prompt ['extend', 'midcycle']
 *   i = 11..15       -> prompt ['midcycle', 'extend'] (NO new_cycle: prev len <= 14)
 *   i = 16..18       -> prompt ['new_cycle', 'midcycle', 'extend'] (prev len >= 15)
 *   i >= 19          -> auto new_cycle
 */
function classifyNewFlowDay({
    dateYmd,
    lastCycleStartYmd,
    lastCycleLastFlowYmd = null,
    isManuallyEnded = false,
}) {
    const clean = normalizeYMD(dateYmd);
    const startClean = normalizeYMD(lastCycleStartYmd);
    if (!clean || !startClean) {
        return { action: 'new_cycle', dayIndex: 1, gap: 0, kind: null, options: [] };
    }

    const dayIndex = diffDaysYMD(startClean, clean) + 1;
    const gap = lastCycleLastFlowYmd
        ? diffDaysYMD(normalizeYMD(lastCycleLastFlowYmd), clean)
        : (dayIndex - 1);

    if (dayIndex <= 0) {
        return { action: 'new_cycle', dayIndex, gap, kind: null, options: [] };
    }

    // Inside ongoing window or gap <= 3 before day 14 (and not manually ended past day 5)
    if (
        dayIndex <= PERIOD_THRESHOLDS.MAX_PERIOD_DURATION &&
        gap >= 0 &&
        gap <= PERIOD_THRESHOLDS.MERGE_MAX_GAP_DAYS &&
        (!isManuallyEnded || dayIndex <= PERIOD_THRESHOLDS.AUTO_EXTEND_MAX_DAY)
    ) {
        return {
            action: 'extend',
            dayIndex,
            gap,
            cancelManualEnd: isManuallyEnded && dayIndex <= PERIOD_THRESHOLDS.AUTO_EXTEND_MAX_DAY,
            kind: null,
            options: [],
        };
    }

    if (dayIndex <= PERIOD_THRESHOLDS.AUTO_EXTEND_MAX_DAY && !isManuallyEnded) {
        return { action: 'extend', dayIndex, gap, cancelManualEnd: false, kind: null, options: [] };
    }

    if (dayIndex <= PERIOD_THRESHOLDS.REOPEN_MAX_DAY) {
        return {
            action: 'prompt',
            dayIndex,
            gap,
            kind: isManuallyEnded ? 'reopen_after_end' : 'late_rebleed',
            options: ['extend', 'midcycle'],
        };
    }

    if (dayIndex <= PERIOD_THRESHOLDS.MIDCYCLE_ONLY_MAX_DAY) {
        return {
            action: 'prompt',
            dayIndex,
            gap,
            kind: 'midcycle_or_extend',
            options: ['midcycle', 'extend'],
        };
    }

    if (dayIndex <= PERIOD_THRESHOLDS.EARLY_CYCLE_MAX_DAY) {
        return {
            action: 'prompt',
            dayIndex,
            gap,
            kind: 'early_cycle_check',
            options: ['new_cycle', 'midcycle', 'extend'],
        };
    }

    return { action: 'new_cycle', dayIndex, gap, kind: null, options: [] };
}

/**
 * Pure, idempotent cycle reconstruction from daily bleeding logs + persisted manual boundaries.
 *
 * Guarantees:
 * - Single-day logs without manual end NEVER produce duration_reliable=true or periodDuration=1.
 * - flow_intent ('new_cycle' | 'extend' | 'midcycle') is always honored across rebuilds.
 * - end_source='manual' is preserved unless a later flow explicitly supersedes or extends past it.
 * - Preserves existing cycle id, notes, and startSource for unchanged start_date rows.
 * - Stores cycleLength across 15..120 days so FIGO 2018 never loses abnormal cycles.
 */
function computeCyclesFromLogs({
    logs = [],
    existingCycles = [],
    todayYmd,
} = {}) {
    const cleanToday = normalizeYMD(todayYmd);

    // Index existing cycles by start_date so id, notes, startSource, and manual end survive rebuilds.
    const existingByStart = new Map();
    const manualEnds = new Map();
    for (const c of existingCycles) {
        const s = normalizeYMD(c.start_date ?? c.startDate);
        if (!s) continue;
        const e = normalizeYMD(c.end_date ?? c.endDate);
        const endSource = c.end_source ?? c.endSource ?? 'open';
        const startSource = c.start_source ?? c.startSource ?? 'log';
        existingByStart.set(s, {
            id: c.id || null,
            startDate: s,
            endDate: e,
            endSource,
            startSource,
            notes: c.notes ?? null,
        });
        if (endSource === 'manual' && e && diffDaysYMD(s, e) >= 0) {
            manualEnds.set(s, e);
        }
    }

    // Deduplicate & sort positive-flow logs chronologically.
    const byDate = new Map();
    for (const l of logs) {
        const d = normalizeYMD(l.log_date ?? l.logDate);
        if (!d) continue;
        const flow = parseInt(l.flow_level ?? l.flowLevel ?? 0, 10) || 0;
        if (flow <= 0) continue;
        const intent = l.flow_intent ?? l.flowIntent ?? null;
        const source = l.flow_source ?? l.flowSource ?? 'user';
        byDate.set(d, {
            date: d,
            flowLevel: flow,
            flowIntent: ['new_cycle', 'extend', 'midcycle'].includes(intent) ? intent : null,
            flowSource: source === 'auto' ? 'auto' : 'user',
        });
    }

    const sortedFlows = Array.from(byDate.values()).sort((a, b) => diffDaysYMD(b.date, a.date));
    const clusters = [];
    const pendingFlowConfirmations = [];

    for (const entry of sortedFlows) {
        // Explicit midcycle bleeding never creates or extends a menstrual cycle.
        if (entry.flowIntent === 'midcycle') {
            continue;
        }

        if (clusters.length === 0) {
            const manualEnd = manualEnds.get(entry.date) || null;
            clusters.push({
                startDate: entry.date,
                lastFlowDate: entry.date,
                manualEndDate: manualEnd,
                extendedPastManualEnd: false,
                flowCount: 1,
                hasAutoSource: entry.flowSource === 'auto',
                hasManualStart: entry.flowIntent === 'new_cycle',
            });
            continue;
        }

        const current = clusters[clusters.length - 1];

        // Explicit user decision: always start a new cycle
        if (entry.flowIntent === 'new_cycle') {
            const manualEnd = manualEnds.get(entry.date) || null;
            clusters.push({
                startDate: entry.date,
                lastFlowDate: entry.date,
                manualEndDate: manualEnd,
                extendedPastManualEnd: false,
                flowCount: 1,
                hasAutoSource: entry.flowSource === 'auto',
                hasManualStart: true,
            });
            continue;
        }

        // Explicit user decision: always extend previous cycle
        if (entry.flowIntent === 'extend') {
            if (current.manualEndDate && diffDaysYMD(current.manualEndDate, entry.date) > 0) {
                current.extendedPastManualEnd = true;
            }
            if (diffDaysYMD(current.lastFlowDate, entry.date) > 0) {
                current.lastFlowDate = entry.date;
            }
            current.flowCount += 1;
            continue;
        }

        // Unannotated bleeding (flow_intent === null): apply Table 2.3
        const hasActiveManualEnd = Boolean(
            current.manualEndDate && !current.extendedPastManualEnd
        );
        const pastManualEnd = hasActiveManualEnd &&
            diffDaysYMD(current.manualEndDate, entry.date) > 0;

        const decision = classifyNewFlowDay({
            dateYmd: entry.date,
            lastCycleStartYmd: current.startDate,
            lastCycleLastFlowYmd: current.lastFlowDate,
            isManuallyEnded: pastManualEnd,
        });

        if (decision.action === 'extend') {
            if (decision.cancelManualEnd || pastManualEnd) {
                current.extendedPastManualEnd = true;
            }
            if (diffDaysYMD(current.lastFlowDate, entry.date) > 0) {
                current.lastFlowDate = entry.date;
            }
            current.flowCount += 1;
        } else if (decision.action === 'prompt') {
            pendingFlowConfirmations.push({
                date: entry.date,
                flowLevel: entry.flowLevel,
                cycleStartDate: current.startDate,
                dayIndex: decision.dayIndex,
                gap: decision.gap,
                kind: decision.kind,
                options: decision.options,
            });
        } else {
            // Auto new cycle (dayIndex >= 19)
            const manualEnd = manualEnds.get(entry.date) || null;
            clusters.push({
                startDate: entry.date,
                lastFlowDate: entry.date,
                manualEndDate: manualEnd,
                extendedPastManualEnd: false,
                flowCount: 1,
                hasAutoSource: entry.flowSource === 'auto',
                hasManualStart: false,
            });
        }
    }

    // Finalize cycles with end_date, end_source, duration_reliable, and 15..120 cycle_length.
    const cycles = clusters.map((cluster, idx) => {
        const isLatest = idx === clusters.length - 1;
        const nextCluster = clusters[idx + 1] || null;
        const existing = existingByStart.get(cluster.startDate) || null;

        let endDate = null;
        let endSource = 'open';
        let periodDuration = null;
        let durationReliable = false;

        const keepManualEnd = cluster.manualEndDate &&
            !cluster.extendedPastManualEnd &&
            diffDaysYMD(cluster.startDate, cluster.manualEndDate) >= 0;

        if (keepManualEnd) {
            const span = diffDaysYMD(cluster.startDate, cluster.manualEndDate) + 1;
            if (span >= 1 && span <= PERIOD_THRESHOLDS.MAX_PERIOD_DURATION) {
                endDate = cluster.manualEndDate;
                endSource = 'manual';
                periodDuration = span;
                durationReliable = true;
            }
        }

        if (!endDate) {
            const daysSinceLastFlow = cleanToday
                ? diffDaysYMD(cluster.lastFlowDate, cleanToday)
                : 999;
            const staysOpen = isLatest &&
                daysSinceLastFlow >= 0 &&
                daysSinceLastFlow <= PERIOD_THRESHOLDS.OPEN_WINDOW_DAYS;

            if (staysOpen) {
                endDate = null;
                endSource = 'open';
                periodDuration = null;
                durationReliable = false;
            } else {
                const span = diffDaysYMD(cluster.startDate, cluster.lastFlowDate) + 1;
                endDate = cluster.lastFlowDate;
                endSource = 'inferred';
                // Single-day forgotten log MUST NOT poison average period duration!
                if (span >= 2 && span <= PERIOD_THRESHOLDS.MAX_PERIOD_DURATION) {
                    periodDuration = span;
                    durationReliable = true;
                } else {
                    periodDuration = null;
                    durationReliable = false;
                }
            }
        }

        let cycleLength = null;
        if (nextCluster) {
            const rawLen = diffDaysYMD(cluster.startDate, nextCluster.startDate);
            if (
                rawLen >= PERIOD_THRESHOLDS.STORE_MIN_CYCLE &&
                rawLen <= PERIOD_THRESHOLDS.STORE_MAX_CYCLE
            ) {
                cycleLength = rawLen;
            }
        }

        const startSource = existing
            ? existing.startSource
            : (cluster.hasAutoSource ? 'settings' : (cluster.hasManualStart ? 'manual' : 'log'));

        return {
            id: existing ? existing.id : null,
            cycleNumber: idx + 1,
            startDate: cluster.startDate,
            endDate,
            cycleLength,
            periodDuration,
            endSource,
            startSource,
            durationReliable,
            notes: existing ? existing.notes : null,
        };
    });

    pendingFlowConfirmations.sort((a, b) => diffDaysYMD(a.date, b.date));

    const lastPeriodDate = cycles.length > 0
        ? cycles[cycles.length - 1].startDate
        : null;

    return {
        cycles,
        lastPeriodDate,
        pendingFlowConfirmations,
    };
}

/**
 * Multi-surge LH peak selector:
 * - Groups positive/peak tests with gap <= 3 days into surges.
 * - Uses the FIRST positive day of the chosen surge (+1 day = estimated ovulation).
 * - If multiple surges exist in one cycle, picks the LATEST surge unless BBT
 *   confirms a sustained thermal shift within 4 days of an earlier surge.
 */
function pickLhSurge(logs = [], startYmd, upperBoundYmd = null, bbtShift = null) {
    const startClean = normalizeYMD(startYmd);
    const upperClean = normalizeYMD(upperBoundYmd);
    if (!startClean) return null;

    const positiveDates = Array.from(new Set(
        logs
            .filter(l => {
                const lh = l.lh_test ?? l.lhTest;
                if (lh !== 'positive' && lh !== 'peak') return false;
                const d = normalizeYMD(l.log_date ?? l.logDate);
                if (!d) return false;
                if (diffDaysYMD(startClean, d) < 0) return false;
                if (upperClean && diffDaysYMD(d, upperClean) < 0) return false;
                return true;
            })
            .map(l => normalizeYMD(l.log_date ?? l.logDate))
    )).sort((a, b) => diffDaysYMD(b, a));

    if (!positiveDates.length) return null;

    const surges = [[positiveDates[0]]];
    for (let i = 1; i < positiveDates.length; i++) {
        const cur = positiveDates[i];
        const curSurge = surges[surges.length - 1];
        const prev = curSurge[curSurge.length - 1];
        if (diffDaysYMD(prev, cur) <= PERIOD_THRESHOLDS.LH_SURGE_MAX_GAP_DAYS) {
            curSurge.push(cur);
        } else {
            surges.push([cur]);
        }
    }

    let chosen = surges[surges.length - 1];
    if (surges.length > 1 && bbtShift?.detected && bbtShift?.ovulationDate) {
        const confirmed = surges.find(surge => {
            const delta = diffDaysYMD(surge[0], bbtShift.ovulationDate);
            return delta >= -1 && delta <= 4;
        });
        if (confirmed) {
            chosen = confirmed;
        }
    }

    const firstPositiveYmd = chosen[0];
    return {
        firstPositiveYmd,
        latestPositiveYmd: chosen[chosen.length - 1],
        ovulationYmd: addDaysYMD(firstPositiveYmd, 1),
        surgeCount: surges.length,
    };
}

/**
 * Learns personal luteal phase length from historical cycles with confirmed ovulation
 * (LH surge or BBT shift) + a recorded next cycle start date.
 * Filters out implausible samples (< 10 or > 17 days) BEFORE computing trimmed mean.
 */
function learnLutealLength({
    cycles = [],
    logs = [],
    override = null,
    detectBbtShiftFn = null,
} = {}) {
    if (override !== null && override !== undefined) {
        const num = parseInt(override, 10);
        if (Number.isFinite(num) && num >= PERIOD_THRESHOLDS.LUTEAL_MIN && num <= PERIOD_THRESHOLDS.LUTEAL_MAX) {
            return { length: num, source: 'manual', sampleCount: 0 };
        }
    }

    const sortedCycles = [...cycles]
        .map(c => ({ startDate: normalizeYMD(c.start_date ?? c.startDate) }))
        .filter(c => Boolean(c.startDate))
        .sort((a, b) => diffDaysYMD(b.startDate, a.startDate));

    const samples = [];
    for (let i = 0; i < sortedCycles.length - 1; i++) {
        const startYmd = sortedCycles[i].startDate;
        const nextStartYmd = sortedCycles[i + 1].startDate;
        const cycleLen = diffDaysYMD(startYmd, nextStartYmd);
        if (cycleLen < PERIOD_THRESHOLDS.STORE_MIN_CYCLE || cycleLen > PERIOD_THRESHOLDS.STORE_MAX_CYCLE) {
            continue;
        }

        const cycleLogs = logs.filter(l => {
            const d = normalizeYMD(l.log_date ?? l.logDate);
            return d && diffDaysYMD(startYmd, d) >= 0 && diffDaysYMD(d, nextStartYmd) > 0;
        });
        if (!cycleLogs.length) continue;

        const bbtShift = typeof detectBbtShiftFn === 'function' ? detectBbtShiftFn(cycleLogs) : null;
        const lhSurge = pickLhSurge(cycleLogs, startYmd, addDaysYMD(nextStartYmd, -1), bbtShift);

        const ovulYmd = lhSurge?.ovulationYmd || (bbtShift?.detected ? bbtShift.ovulationDate : null);
        if (!ovulYmd) continue;

        const lutealDays = diffDaysYMD(ovulYmd, nextStartYmd);
        // Filter outliers BEFORE averaging!
        if (lutealDays >= PERIOD_THRESHOLDS.LUTEAL_MIN && lutealDays <= PERIOD_THRESHOLDS.LUTEAL_MAX) {
            samples.push(lutealDays);
        }
    }

    if (samples.length < PERIOD_THRESHOLDS.LUTEAL_MIN_SAMPLES) {
        return {
            length: PERIOD_THRESHOLDS.LUTEAL_DEFAULT,
            source: 'default',
            sampleCount: samples.length,
        };
    }

    const ordered = [...samples].sort((a, b) => a - b);
    const trimmed = ordered.length >= 5 ? ordered.slice(1, -1) : ordered;
    const mean = trimmed.reduce((sum, v) => sum + v, 0) / trimmed.length;
    return {
        length: clampInt(Math.round(mean), PERIOD_THRESHOLDS.LUTEAL_MIN, PERIOD_THRESHOLDS.LUTEAL_MAX, 14),
        source: 'learned',
        sampleCount: samples.length,
    };
}

/**
 * Builds transparent prediction window (±σ), confidence score (55..96), and Vietnamese reasons.
 */
function buildPredictionMeta({
    predictLengths = [],
    stdDev = 0,
    effectiveCycleLength = 28,
    lutealInfo = { length: 14, source: 'default', sampleCount: 0 },
    nextPeriodDate = null,
    ovulationDate = null,
    ovulationConfirmedByBiomarker = false,
    isDynamicShifted = false,
    biomarkerNote = null,
    unreliableSingleDayCount = 0,
    isIrregular = false,
} = {}) {
    const sampleCount = predictLengths.length;
    let windowRadiusDays;
    if (isIrregular) {
        windowRadiusDays = clampInt(Math.max(4, Math.ceil(stdDev * 1.25)), 4, 7, 4);
    } else if (sampleCount < 2) {
        windowRadiusDays = 2;
    } else if (stdDev <= 1.2) {
        windowRadiusDays = 1;
    } else if (stdDev <= 2.6) {
        windowRadiusDays = 2;
    } else {
        windowRadiusDays = 3;
    }

    const windowStart = nextPeriodDate ? addDaysYMD(nextPeriodDate, -windowRadiusDays) : null;
    const windowEnd = nextPeriodDate ? addDaysYMD(nextPeriodDate, windowRadiusDays) : null;

    let confidence = 60;
    if (sampleCount >= 4) confidence += 20;
    else if (sampleCount === 3) confidence += 15;
    else if (sampleCount === 2) confidence += 10;
    else if (sampleCount === 1) confidence += 5;

    if (sampleCount >= 2) {
        if (stdDev <= 1.5) confidence += 10;
        else if (stdDev <= 2.5) confidence += 6;
        else if (stdDev <= 4.0) confidence += 0;
        else confidence -= 8;
    }
    if (ovulationConfirmedByBiomarker) confidence += 6;
    if (lutealInfo.source === 'learned') confidence += 4;
    if (isIrregular && !ovulationConfirmedByBiomarker) {
        confidence = Math.min(confidence, 74);
    }
    confidence = clampInt(confidence, 55, 96, 62);

    const confidenceLabel = isIrregular
        ? 'Biến động tự nhiên'
        : (confidence >= 85 ? 'Cao' : (confidence >= 70 ? 'Khá' : 'Đang học thêm'));

    const reasons = [];
    if (sampleCount >= 2) {
        reasons.push(
            `Trung bình có trọng số từ ${Math.min(sampleCount, 4)} chu kỳ gần nhất: ${effectiveCycleLength} ngày (độ lệch ±${stdDev.toFixed(1)} ngày).`
        );
    } else if (sampleCount === 1) {
        reasons.push(`Dựa trên 1 chu kỳ đã ghi nhận (${effectiveCycleLength} ngày) — cần thêm lịch sử để tăng độ chuẩn.`);
    } else {
        reasons.push(`Dùng độ dài chu kỳ mặc định bạn đã cài đặt (${effectiveCycleLength} ngày).`);
    }

    if (lutealInfo.source === 'learned') {
        reasons.push(`Pha hoàng thể cá nhân: ${lutealInfo.length} ngày (tự học từ ${lutealInfo.sampleCount} chu kỳ có LH/BBT).`);
    } else if (lutealInfo.source === 'manual') {
        reasons.push(`Pha hoàng thể theo cài đặt của bạn: ${lutealInfo.length} ngày.`);
    } else {
        reasons.push(`Pha hoàng thể mặc định: ${lutealInfo.length} ngày (chưa đủ ≥ 3 chu kỳ xác nhận LH/BBT).`);
    }

    if (isDynamicShifted && ovulationDate) {
        reasons.push(`Đã tự dời ngày dự kiến theo mốc rụng trứng thực tế (${ovulationDate}).`);
    } else if (biomarkerNote) {
        reasons.push(biomarkerNote);
    }
    if (unreliableSingleDayCount > 0) {
        reasons.push(`Đã bỏ qua ${unreliableSingleDayCount} kỳ chỉ có 1 ngày ghi nhận để không làm lệch độ dài kỳ kinh.`);
    }
    if (isIrregular) {
        reasons.push(`Bạn đang bật chế độ chu kỳ không đều — khoảng dự đoán được mở rộng ±${windowRadiusDays} ngày để phản ánh đúng nhịp tự nhiên.`);
    }

    return {
        windowStart,
        windowEnd,
        windowRadiusDays,
        stdDev: Number(stdDev.toFixed(2)),
        confidenceScore: confidence,
        confidenceLabel,
        personalLutealLength: lutealInfo.length,
        lutealSource: lutealInfo.source,
        isIrregular: Boolean(isIrregular),
        reasons,
    };
}

/**
 * Generates a single authoritative daily timeline [today - pastDays .. today + futureDays]
 * consumed by Hero, Calendar, and WeekStrip so all 3 views never disagree.
 */
function buildDayTimeline({
    todayYmd,
    lastPeriodYmd,
    effectiveCycleLength = 28,
    effectiveDuration = 5,
    ovulationDay = 14,
    fertileWindowStart = 9,
    fertileWindowEnd = 15,
    predictionMeta = null,
    statusData = null,
    cycles = [],
    logs = [],
    pastDays = 45,
    futureDays = 65,
} = {}) {
    const cleanToday = normalizeYMD(todayYmd);
    const cleanLast = normalizeYMD(lastPeriodYmd);
    if (!cleanToday || !cleanLast) return [];

    const avgLen = clampInt(effectiveCycleLength, 20, 45, 28);
    const avgDur = clampInt(effectiveDuration, 2, 10, 5);
    const lutealLen = clampInt(predictionMeta?.personalLutealLength, 10, 17, 14);
    const winStart = predictionMeta?.windowStart || null;
    const winEnd = predictionMeta?.windowEnd || null;

    const sortedCycles = [...cycles]
        .map(c => ({
            startDate: normalizeYMD(c.start_date ?? c.startDate),
            endDate: normalizeYMD(c.end_date ?? c.endDate),
            endSource: c.end_source ?? c.endSource ?? 'open',
            durationReliable: c.duration_reliable ?? c.durationReliable ?? false,
            periodDuration: c.period_duration ?? c.periodDuration ?? null,
            cycleLength: c.cycle_length ?? c.cycleLength ?? null,
        }))
        .filter(c => Boolean(c.startDate))
        .sort((a, b) => diffDaysYMD(b.startDate, a.startDate));

    const logByDate = new Map();
    for (const l of logs) {
        const d = normalizeYMD(l.log_date ?? l.logDate);
        if (d) logByDate.set(d, l);
    }

    const cycleStarts = new Set(sortedCycles.map(c => c.startDate));
    const manualEnds = new Set(
        sortedCycles.filter(c => c.endSource === 'manual' && c.endDate).map(c => c.endDate)
    );

    const activeNext = statusData?.nextPeriodDate || addDaysYMD(cleanLast, avgLen);
    const activeSpan = Math.max(15, diffDaysYMD(cleanLast, activeNext));
    const isCurrentlyLate = statusData?.status === 'late' ||
        statusData?.status === 'in_expected_window' ||
        statusData?.status === 'snoozed_waiting';

    const timeline = [];
    for (let offset = -pastDays; offset <= futureDays; offset++) {
        const d = addDaysYMD(cleanToday, offset);
        const isToday = offset === 0;
        const isFuture = offset > 0;
        const log = logByDate.get(d) || null;
        const hasFlow = (parseInt(log?.flow_level ?? log?.flowLevel ?? 0, 10) || 0) > 0;
        const flowIntent = log?.flow_intent ?? log?.flowIntent ?? null;
        const isMidcycleFlow = hasFlow && flowIntent === 'midcycle';
        const hasLhPeak = log?.lh_test === 'positive' || log?.lh_test === 'peak';
        const intimacyObj = log?.intimacy_details ?? log?.intimacyDetails ?? {};
        const intimacyAct = (typeof intimacyObj === 'object' ? intimacyObj?.activity : null) || log?.intimacy || null;
        const hasIntimacy = Boolean(intimacyAct && intimacyAct !== 'none' && intimacyAct !== 'false');
        const isInPredictionWindow = Boolean(
            winStart && winEnd && diffDaysYMD(winStart, d) >= 0 && diffDaysYMD(d, winEnd) >= 0
        );

        let entry = null;

        // 1. Today uses exact fused Hero statusData
        if (isToday && statusData) {
            entry = {
                date: d,
                cycleDay: statusData.currentCycleDay,
                phase: statusData.phase,
                phaseName: statusData.phaseName,
                statusText: statusData.status === 'late'
                    ? (statusData.daysLate > 0 ? `Trễ ${statusData.daysLate} ngày` : 'Dự kiến đến kỳ hôm nay')
                    : (statusData.status === 'snoozed_waiting'
                        ? 'Đang chờ kỳ ghé'
                        : (statusData.status === 'in_expected_window'
                            ? 'Trong khoảng dự kiến đến kỳ'
                            : (statusData.isPeriodToday || statusData.phase === 'menstrual'
                                ? `Kỳ kinh · ${effectiveDuration} ngày`
                                : `Còn ${statusData.daysUntilNext} ngày tới kỳ`))),
                fertilityLabel: statusData.fertilityLabel,
                fertilityChancePercent: statusData.fertilityChancePercent,
                isPredicted: false,
            };
        } else if (hasFlow && !isMidcycleFlow) {
            // 2. Confirmed bleeding log
            const matchedCycle = [...sortedCycles].reverse().find(c => diffDaysYMD(c.startDate, d) >= 0);
            const cDay = matchedCycle ? diffDaysYMD(matchedCycle.startDate, d) + 1 : 1;
            entry = {
                date: d,
                cycleDay: cDay,
                phase: 'menstrual',
                phaseName: 'Ngày Đèn Đỏ',
                statusText: 'Đã ghi nhận hành kinh',
                fertilityLabel: 'Rất Thấp (< 1%)',
                fertilityChancePercent: 1,
                isPredicted: false,
            };
        } else if (hasLhPeak) {
            const matchedCycle = [...sortedCycles].reverse().find(c => diffDaysYMD(c.startDate, d) >= 0);
            const cDay = matchedCycle ? diffDaysYMD(matchedCycle.startDate, d) + 1 : 1;
            entry = {
                date: d,
                cycleDay: cDay,
                phase: 'ovulation',
                phaseName: 'Que LH Dương Tính',
                statusText: 'Dấu hiệu sắp rụng trứng',
                fertilityLabel: 'ĐỈNH ĐIỂM ⭐ (~31%)',
                fertilityChancePercent: 31,
                isPredicted: false,
            };
        } else {
            // 3. Check historical recorded cycle spans
            for (let i = 0; i < sortedCycles.length; i++) {
                const c = sortedCycles[i];
                const isLatest = i === sortedCycles.length - 1;
                const nextS = !isLatest ? sortedCycles[i + 1].startDate : null;
                const cDur = c.endSource === 'manual' && c.endDate
                    ? clampInt(diffDaysYMD(c.startDate, c.endDate) + 1, 1, 14, avgDur)
                    : (c.durationReliable && c.periodDuration ? c.periodDuration : avgDur);
                const cEnd = c.endSource === 'manual' && c.endDate
                    ? c.endDate
                    : (c.durationReliable && c.endDate ? c.endDate : addDaysYMD(c.startDate, cDur - 1));

                // Bleeding window of recorded cycle (respects open/estimated duration!)
                if (diffDaysYMD(c.startDate, d) >= 0 && diffDaysYMD(d, cEnd) >= 0) {
                    const cDay = diffDaysYMD(c.startDate, d) + 1;
                    entry = {
                        date: d,
                        cycleDay: cDay,
                        phase: 'menstrual',
                        phaseName: isFuture ? 'Dự kiến hành kinh' : 'Ngày Đèn Đỏ',
                        statusText: isFuture ? `Dự kiến kỳ kinh (${cDur} ngày)` : `Ngày ${cDay} hành kinh`,
                        fertilityLabel: 'Rất Thấp (< 1%)',
                        fertilityChancePercent: 1,
                        isPredicted: isFuture || (c.endSource !== 'manual' && !c.durationReliable),
                    };
                    break;
                }

                // Inter-cycle historical phase
                if (nextS && diffDaysYMD(c.startDate, d) >= 0 && diffDaysYMD(d, nextS) > 0) {
                    const actualLen = diffDaysYMD(c.startDate, nextS);
                    const cDay = diffDaysYMD(c.startDate, d) + 1;
                    const ovDay = Math.max(cDur + 2, actualLen - lutealLen);
                    const fStart = Math.max(cDur + 1, ovDay - 5);
                    const fEnd = Math.min(actualLen - 1, ovDay + 1);
                    const w = wilcoxFertilityForOffset(cDay - ovDay);
                    if (cDay === ovDay) {
                        entry = {
                            date: d, cycleDay: cDay, phase: 'ovulation', phaseName: 'Đỉnh Rụng Trứng',
                            statusText: 'Ngày rụng trứng ước tính', fertilityLabel: w.fertilityLabel,
                            fertilityChancePercent: w.fertilityChancePercent, isPredicted: false,
                        };
                    } else if (cDay >= fStart && cDay <= fEnd) {
                        entry = {
                            date: d, cycleDay: cDay,
                            phase: cDay <= ovDay ? 'ovulation' : 'luteal',
                            phaseName: cDay <= ovDay ? 'Cửa Sổ Thụ Thai' : 'Hậu Rụng Trứng',
                            statusText: cDay <= ovDay ? 'Vùng dễ thụ thai' : 'Sau rụng trứng',
                            fertilityLabel: w.fertilityLabel, fertilityChancePercent: w.fertilityChancePercent,
                            isPredicted: false,
                        };
                    } else if (cDay < fStart) {
                        entry = {
                            date: d, cycleDay: cDay, phase: 'follicular', phaseName: 'Pha Nang Trứng',
                            statusText: `Còn ${Math.max(0, actualLen - cDay + 1)} ngày tới kỳ`,
                            fertilityLabel: 'Thấp (~4%)', fertilityChancePercent: 4, isPredicted: false,
                        };
                    } else {
                        const left = Math.max(0, actualLen - cDay + 1);
                        entry = {
                            date: d, cycleDay: cDay, phase: 'luteal',
                            phaseName: left <= 4 ? 'Pha Hoàng Thể (PMS)' : 'Pha Hoàng Thể',
                            statusText: `Còn ${left} ngày tới kỳ`,
                            fertilityLabel: left <= 4 ? 'Rất Thấp (< 1%)' : 'Thấp (Vùng an toàn)',
                            fertilityChancePercent: left <= 4 ? 1 : 3, isPredicted: false,
                        };
                    }
                    break;
                }
            }

            if (!entry) {
                const daysFromLast = diffDaysYMD(cleanLast, d);
                if (daysFromLast >= 0 && daysFromLast < activeSpan) {
                    const cDay = daysFromLast + 1;
                    const w = wilcoxFertilityForOffset(cDay - ovulationDay);
                    if (cDay <= avgDur) {
                        entry = {
                            date: d, cycleDay: cDay, phase: 'menstrual',
                            phaseName: isFuture ? 'Dự kiến hành kinh' : 'Ngày Đèn Đỏ',
                            statusText: isFuture ? `Dự kiến kỳ kinh (${avgDur} ngày)` : `Ngày ${cDay} hành kinh`,
                            fertilityLabel: 'Rất Thấp (< 1%)', fertilityChancePercent: 1, isPredicted: isFuture,
                        };
                    } else if (cDay === ovulationDay) {
                        entry = {
                            date: d, cycleDay: cDay, phase: 'ovulation', phaseName: 'Đỉnh Rụng Trứng',
                            statusText: 'Khả năng thụ thai cao nhất', fertilityLabel: w.fertilityLabel,
                            fertilityChancePercent: w.fertilityChancePercent, isPredicted: isFuture,
                        };
                    } else if (cDay >= fertileWindowStart && cDay <= fertileWindowEnd) {
                        entry = {
                            date: d, cycleDay: cDay,
                            phase: cDay <= ovulationDay ? 'ovulation' : 'luteal',
                            phaseName: cDay <= ovulationDay ? 'Cửa Sổ Thụ Thai' : 'Hậu Rụng Trứng',
                            statusText: cDay <= ovulationDay ? 'Vùng dễ thụ thai' : 'Hậu rụng trứng (~2%)',
                            fertilityLabel: w.fertilityLabel, fertilityChancePercent: w.fertilityChancePercent,
                            isPredicted: isFuture,
                        };
                    } else if (cDay < fertileWindowStart) {
                        entry = {
                            date: d, cycleDay: cDay, phase: 'follicular', phaseName: 'Pha Nang Trứng',
                            statusText: `Còn ${Math.max(0, activeSpan - cDay + 1)} ngày tới kỳ`,
                            fertilityLabel: 'Thấp (~4%)', fertilityChancePercent: 4, isPredicted: isFuture,
                        };
                    } else {
                        const left = Math.max(0, activeSpan - cDay + 1);
                        entry = {
                            date: d, cycleDay: cDay, phase: 'luteal',
                            phaseName: left <= 4 ? 'Pha Hoàng Thể (PMS)' : 'Pha Hoàng Thể',
                            statusText: `Còn ${left} ngày tới kỳ`,
                            fertilityLabel: left <= 4 ? 'Rất Thấp (< 1%)' : 'Thấp (Vùng an toàn)',
                            fertilityChancePercent: left <= 4 ? 1 : 3, isPredicted: isFuture,
                        };
                    }
                } else if (daysFromLast >= activeSpan && !isFuture && isCurrentlyLate) {
                    const lateDays = daysFromLast - activeSpan;
                    const inWin = isInPredictionWindow && statusData?.status === 'in_expected_window';
                    const isSnoozed = statusData?.status === 'snoozed_waiting';
                    entry = {
                        date: d,
                        cycleDay: daysFromLast + 1,
                        phase: (inWin || isSnoozed) ? 'luteal' : 'late',
                        phaseName: isSnoozed
                            ? 'Đang chờ kỳ ghé'
                            : (inWin ? 'Trong khoảng dự kiến' : 'Đang trễ kỳ'),
                        statusText: isSnoozed
                            ? 'Đang chờ kỳ ghé'
                            : (inWin ? 'Trong khoảng dự kiến đến kỳ' : `Trễ ${lateDays} ngày`),
                        fertilityLabel: 'Thấp',
                        fertilityChancePercent: 3,
                        isPredicted: false,
                    };
                } else if (daysFromLast < 0) {
                    // Project before earliest cycle
                    const mod = ((daysFromLast % avgLen) + avgLen) % avgLen;
                    const cDay = mod + 1;
                    const ovDay = Math.max(avgDur + 2, avgLen - lutealLen);
                    const fStart = Math.max(avgDur + 1, ovDay - 5);
                    const fEnd = Math.min(avgLen - 1, ovDay + 1);
                    const w = wilcoxFertilityForOffset(cDay - ovDay);
                    if (cDay <= avgDur) {
                        entry = {
                            date: d, cycleDay: cDay, phase: 'menstrual', phaseName: 'Dự kiến hành kinh',
                            statusText: `Dự kiến kỳ kinh (${avgDur} ngày)`, fertilityLabel: 'Rất Thấp (< 1%)',
                            fertilityChancePercent: 1, isPredicted: true,
                        };
                    } else if (cDay >= fStart && cDay <= fEnd) {
                        entry = {
                            date: d, cycleDay: cDay,
                            phase: cDay <= ovDay ? 'ovulation' : 'luteal',
                            phaseName: cDay === ovDay ? 'Đỉnh Rụng Trứng' : (cDay < ovDay ? 'Cửa Sổ Thụ Thai' : 'Hậu Rụng Trứng'),
                            statusText: cDay <= ovDay ? 'Vùng dễ thụ thai' : 'Hậu rụng trứng (~2%)',
                            fertilityLabel: w.fertilityLabel, fertilityChancePercent: w.fertilityChancePercent,
                            isPredicted: true,
                        };
                    } else if (cDay < fStart) {
                        entry = {
                            date: d, cycleDay: cDay, phase: 'follicular', phaseName: 'Pha Nang Trứng',
                            statusText: `Còn ${Math.max(0, avgLen - cDay + 1)} ngày tới kỳ`,
                            fertilityLabel: 'Thấp (~4%)', fertilityChancePercent: 4, isPredicted: true,
                        };
                    } else {
                        const left = Math.max(0, avgLen - cDay + 1);
                        entry = {
                            date: d, cycleDay: cDay, phase: 'luteal',
                            phaseName: left <= 4 ? 'Pha Hoàng Thể (PMS)' : 'Pha Hoàng Thể',
                            statusText: `Còn ${left} ngày tới kỳ`,
                            fertilityLabel: left <= 4 ? 'Rất Thấp (< 1%)' : 'Thấp (Vùng an toàn)',
                            fertilityChancePercent: left <= 4 ? 1 : 3, isPredicted: true,
                        };
                    }
                } else {
                    // Future predicted cycles anchored from activeNext (or tomorrow if overdue)
                    const futureBase = isCurrentlyLate ? addDaysYMD(cleanToday, 1) : activeNext;
                    const offsetFuture = diffDaysYMD(futureBase, d);
                    const mod = offsetFuture < 0 ? 0 : (offsetFuture % avgLen);
                    const cDay = mod + 1;
                    const ovDay = Math.max(avgDur + 2, avgLen - lutealLen);
                    const fStart = Math.max(avgDur + 1, ovDay - 5);
                    const fEnd = Math.min(avgLen - 1, ovDay + 1);
                    const w = wilcoxFertilityForOffset(cDay - ovDay);
                    if (cDay <= avgDur) {
                        entry = {
                            date: d, cycleDay: cDay, phase: 'menstrual', phaseName: 'Dự kiến hành kinh',
                            statusText: `Dự kiến kỳ kinh (${avgDur} ngày)`, fertilityLabel: 'Rất Thấp (< 1%)',
                            fertilityChancePercent: 1, isPredicted: true,
                        };
                    } else if (cDay >= fStart && cDay <= fEnd) {
                        entry = {
                            date: d, cycleDay: cDay,
                            phase: cDay <= ovDay ? 'ovulation' : 'luteal',
                            phaseName: cDay === ovDay ? 'Đỉnh Rụng Trứng' : (cDay < ovDay ? 'Cửa Sổ Thụ Thai' : 'Hậu Rụng Trứng'),
                            statusText: cDay <= ovDay ? 'Vùng dễ thụ thai' : 'Hậu rụng trứng (~2%)',
                            fertilityLabel: w.fertilityLabel, fertilityChancePercent: w.fertilityChancePercent,
                            isPredicted: true,
                        };
                    } else if (cDay < fStart) {
                        entry = {
                            date: d, cycleDay: cDay, phase: 'follicular', phaseName: 'Pha Nang Trứng',
                            statusText: `Còn ${Math.max(0, avgLen - cDay + 1)} ngày tới kỳ`,
                            fertilityLabel: 'Thấp (~4%)', fertilityChancePercent: 4, isPredicted: true,
                        };
                    } else {
                        const left = Math.max(0, avgLen - cDay + 1);
                        entry = {
                            date: d, cycleDay: cDay, phase: 'luteal',
                            phaseName: left <= 4 ? 'Pha Hoàng Thể (PMS)' : 'Pha Hoàng Thể',
                            statusText: `Còn ${left} ngày tới kỳ`,
                            fertilityLabel: left <= 4 ? 'Rất Thấp (< 1%)' : 'Thấp (Vùng an toàn)',
                            fertilityChancePercent: left <= 4 ? 1 : 3, isPredicted: true,
                        };
                    }
                }
            }
        }

        const isRiskyIntimacy = hasIntimacy &&
            intimacyAct === 'unprotected' &&
            entry.fertilityChancePercent >= 10;

        timeline.push({
            ...entry,
            isInPredictionWindow,
            hasFlow,
            isMidcycleFlow,
            isCycleStart: cycleStarts.has(d),
            isCycleEnd: manualEnds.has(d),
            hasIntimacy,
            isRiskyIntimacy,
        });
    }

    return timeline;
}

/**
 * Safe predictive care forecast for partner (strictly NO sensitive medical/intimacy data).
 */
function buildPartnerCareForecast({ statusData = null, symptomPatterns = [] } = {}) {
    if (!statusData) return null;
    const daysLeft = statusData.daysUntilNext ?? 99;
    const isMenstrual = statusData.phase === 'menstrual';
    const isPms = statusData.status === 'pms' || (daysLeft > 0 && daysLeft <= 4);

    if (!isMenstrual && !isPms) {
        return null;
    }

    const patternKey = isMenstrual ? 'menstrual' : 'luteal';
    const matched = symptomPatterns.find(p => p.phase === patternKey);
    const tips = [];
    if (isMenstrual) {
        tips.push('Chuẩn bị sẵn trà gừng ấm hoặc túi chườm bụng 40°C.');
    } else {
        tips.push(`Còn khoảng ${daysLeft} ngày nữa tới kỳ — chuẩn bị sẵn đồ ngọt nhẹ nàng thích nhé.`);
    }
    if (matched?.topSymptoms?.length) {
        const topSym = matched.topSymptoms[0].name;
        tips.push(`Ở pha này nàng hay gặp "${topSym}" — hỏi han nhẹ nhàng và ưu tiên nghỉ ngơi.`);
    } else if (matched?.topMoods?.length) {
        const topMood = matched.topMoods[0].name;
        tips.push(`Tâm trạng thường gặp ở pha này: "${topMood}" — kiên nhẫn lắng nghe nhé.`);
    }

    return {
        active: true,
        daysUntil: isMenstrual ? 0 : Math.max(0, daysLeft),
        targetPhase: isMenstrual ? 'menstrual' : 'pms',
        headline: isMenstrual
            ? 'Chăm sóc dịu dàng trong kỳ dâu'
            : `Dự báo chăm nàng ${daysLeft} ngày tới`,
        topComfortTips: tips.slice(0, 2),
    };
}

/**
 * Identifies newly added bleeding cluster starts in bulk calendar editing that should
 * be tagged `flow_intent = 'new_cycle'` automatically so the user is not nagged with
 * unnecessary confirmation banners after intentionally painting a new cycle.
 *
 * Strict rule (matches Plan v2 STORE_MIN_CYCLE):
 * - A cluster's start date is tagged ONLY when it does not attach (gap <= 3) to an existing
 *   bleeding day before it AND diffDaysYMD(prevCycleStart, clusterStart) >= 15 (i.e. i >= 16).
 */
function tagNewClusterStarts(addDates = [], existingFlowDates = [], existingCycleStarts = []) {
    const cleanAdds = Array.from(new Set(addDates.map(normalizeYMD).filter(Boolean))).sort();
    if (cleanAdds.length === 0) return [];

    const existingFlows = Array.from(new Set(existingFlowDates.map(normalizeYMD).filter(Boolean))).sort();
    const knownStarts = Array.from(new Set(existingCycleStarts.map(normalizeYMD).filter(Boolean))).sort();

    // Group addDates into clusters with gap <= MERGE_MAX_GAP_DAYS (3)
    const clusters = [];
    for (const d of cleanAdds) {
        if (clusters.length === 0) {
            clusters.push({ start: d, end: d });
            continue;
        }
        const last = clusters[clusters.length - 1];
        if (diffDaysYMD(last.end, d) <= PERIOD_THRESHOLDS.MERGE_MAX_GAP_DAYS) {
            last.end = d;
        } else {
            clusters.push({ start: d, end: d });
        }
    }

    const autoNewCycleStartDates = [];
    const seenStarts = [...knownStarts];

    for (const cl of clusters) {
        // Does this cluster extend an existing bleeding day within <= 3 days before cl.start?
        const attachesToExisting = existingFlows.some((f) => {
            const diff = diffDaysYMD(f, cl.start);
            return diff >= 0 && diff <= PERIOD_THRESHOLDS.MERGE_MAX_GAP_DAYS;
        });
        if (attachesToExisting) continue;

        // Find the latest cycle start strictly before cl.start
        const prevStarts = seenStarts.filter(s => diffDaysYMD(s, cl.start) > 0).sort();
        const prevStart = prevStarts.length > 0 ? prevStarts[prevStarts.length - 1] : null;
        if (!prevStart || diffDaysYMD(prevStart, cl.start) >= PERIOD_THRESHOLDS.STORE_MIN_CYCLE) {
            autoNewCycleStartDates.push(cl.start);
            seenStarts.push(cl.start);
        }
    }

    return autoNewCycleStartDates;
}

module.exports = {
    PERIOD_THRESHOLDS,
    clampInt,
    normalizeYMD,
    diffDaysYMD,
    addDaysYMD,
    wilcoxFertilityForOffset,
    classifyNewFlowDay,
    computeCyclesFromLogs,
    pickLhSurge,
    learnLutealLength,
    buildPredictionMeta,
    buildDayTimeline,
    buildPartnerCareForecast,
    tagNewClusterStarts,
};
