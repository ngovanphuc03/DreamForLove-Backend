'use strict';

const {
    PERIOD_THRESHOLDS,
    normalizeYMD,
    wilcoxFertilityForOffset,
    classifyNewFlowDay,
    computeCyclesFromLogs,
    pickLhSurge,
    learnLutealLength,
    buildPredictionMeta,
    buildDayTimeline,
    buildPartnerCareForecast,
    tagNewClusterStarts,
} = require('../src/services/periodCycleEngine');
const {
    detectBbtShift,
    evaluateFIGOHealth,
    calculatePeriodStatus,
    resolveTodayYmd,
    withPeriodTx,
    resolveCycleClearSpanEnd,
    rebuildCyclesFromLogs,
    filterPeriodResponseForViewer,
    bulkEditPeriodDays,
    getLocalTodayYMD,
    addDaysYMD,
} = require('../src/controllers/period.controller');

describe('periodCycleEngine — Pure Idempotent Cycle Engine (Plan v2)', () => {
    test('1. Single-day forgotten log NEVER poisons period duration even after 4+ days', () => {
        const logs = [{ log_date: '2026-12-01', flow_level: 2 }];

        for (const today of ['2026-12-01', '2026-12-03', '2026-12-04', '2026-12-08']) {
            const res = computeCyclesFromLogs({ logs, existingCycles: [], todayYmd: today });
            expect(res.cycles).toHaveLength(1);
            expect(res.cycles[0].durationReliable).toBe(false);
            expect(res.cycles[0].periodDuration).toBeNull();
            if (today === '2026-12-01' || today === '2026-12-03') {
                expect(res.cycles[0].endSource).toBe('open');
                expect(res.cycles[0].endDate).toBeNull();
            } else {
                expect(res.cycles[0].endSource).toBe('inferred');
                expect(res.cycles[0].endDate).toBe('2026-12-01');
            }
        }

        // Hero still reports menstrual phase during estimated 5 days
        const heroDay3 = calculatePeriodStatus('2026-12-01', 28, 5, { todayYmd: '2026-12-03' });
        expect(heroDay3.phase).toBe('menstrual');
    });

    test('2. Amended Table 2.3: i=15 offers 2 choices; i=16 offers 3 choices; confirm new_cycle persists across i=17', () => {
        const d15 = classifyNewFlowDay({
            dateYmd: '2026-12-15',
            lastCycleStartYmd: '2026-12-01',
            lastCycleLastFlowYmd: '2026-12-04',
        });
        expect(d15.dayIndex).toBe(15);
        expect(d15.action).toBe('prompt');
        expect(d15.options).toEqual(['midcycle', 'extend']);

        const d16 = classifyNewFlowDay({
            dateYmd: '2026-12-16',
            lastCycleStartYmd: '2026-12-01',
            lastCycleLastFlowYmd: '2026-12-04',
        });
        expect(d16.dayIndex).toBe(16);
        expect(d16.action).toBe('prompt');
        expect(d16.options).toEqual(['new_cycle', 'midcycle', 'extend']);

        const d19 = classifyNewFlowDay({
            dateYmd: '2026-12-19',
            lastCycleStartYmd: '2026-12-01',
            lastCycleLastFlowYmd: '2026-12-04',
        });
        expect(d19.action).toBe('new_cycle');

        // Confirm new_cycle on i=16 (2026-12-16), then log i=17 (2026-12-17)
        const logs = [
            { log_date: '2026-12-01', flow_level: 2 },
            { log_date: '2026-12-02', flow_level: 3 },
            { log_date: '2026-12-03', flow_level: 2 },
            { log_date: '2026-12-04', flow_level: 1 },
            { log_date: '2026-12-16', flow_level: 2, flow_intent: 'new_cycle' },
            { log_date: '2026-12-17', flow_level: 3 },
        ];
        const res = computeCyclesFromLogs({ logs, existingCycles: [], todayYmd: '2026-12-17' });
        expect(res.pendingFlowConfirmations).toEqual([]);
        expect(res.cycles).toHaveLength(2);
        expect(res.cycles[0].cycleLength).toBe(15); // >= STORE_MIN_CYCLE (15) -> FIGO sees it!
        expect(res.cycles[1].startDate).toBe('2026-12-16');
        expect(res.cycles[1].endSource).toBe('open');
        expect(res.lastPeriodDate).toBe('2026-12-16');
    });

    test('3. Manual end survives mood/symptom log; later bleeding supersedes manual end', () => {
        const logs = [
            { log_date: '2026-12-01', flow_level: 2 },
            { log_date: '2026-12-02', flow_level: 3 },
            { log_date: '2026-12-03', flow_level: 1 },
        ];
        const existingCycles = [
            { id: 'c1', start_date: '2026-12-01', end_date: '2026-12-03', end_source: 'manual', notes: 'Nhẹ nhàng' },
        ];
        // Logging mood on 2026-12-03 (flow=0) leaves manual end untouched
        const afterMood = computeCyclesFromLogs({
            logs: [...logs, { log_date: '2026-12-03', flow_level: 0 }],
            existingCycles,
            todayYmd: '2026-12-03',
        });
        expect(afterMood.cycles[0].endSource).toBe('manual');
        expect(afterMood.cycles[0].endDate).toBe('2026-12-03');
        expect(afterMood.cycles[0].id).toBe('c1');
        expect(afterMood.cycles[0].notes).toBe('Nhẹ nhàng');

        // Logging flow on day 4 (2026-12-04) supersedes manual end
        const afterNewFlow = computeCyclesFromLogs({
            logs: [...logs, { log_date: '2026-12-04', flow_level: 2 }],
            existingCycles,
            todayYmd: '2026-12-04',
        });
        expect(afterNewFlow.cycles[0].endSource).toBe('open');
        expect(afterNewFlow.cycles[0].endDate).toBeNull();

        // Manual end on day 4 + flow on day 8 (i=8) triggers prompt reopen_after_end
        const day8 = computeCyclesFromLogs({
            logs: [...logs, { log_date: '2026-12-08', flow_level: 2 }],
            existingCycles: [{ id: 'c1', start_date: '2026-12-01', end_date: '2026-12-04', end_source: 'manual' }],
            todayYmd: '2026-12-08',
        });
        expect(day8.pendingFlowConfirmations).toHaveLength(1);
        expect(day8.pendingFlowConfirmations[0].kind).toBe('reopen_after_end');
        expect(day8.pendingFlowConfirmations[0].options).toEqual(['extend', 'midcycle']);
    });

    test('4. Auto-backed settings start date survives repeated rebuilds (no phantom cycles)', () => {
        const logs = [{ log_date: '2026-12-03', flow_level: 2, flow_intent: 'new_cycle', flow_source: 'auto' }];
        const pass1 = computeCyclesFromLogs({ logs, existingCycles: [], todayYmd: '2026-12-05' });
        expect(pass1.cycles).toHaveLength(1);
        expect(pass1.cycles[0].startDate).toBe('2026-12-03');
        expect(pass1.cycles[0].startSource).toBe('settings');

        const pass2 = computeCyclesFromLogs({ logs, existingCycles: pass1.cycles, todayYmd: '2026-12-05' });
        expect(pass2).toEqual(pass1);
    });

    test('5. Strict idempotency across complex logs (midcycle + gap<=3 + gap=4 + pending)', () => {
        const logs = [
            { log_date: '2026-10-01', flow_level: 2 },
            { log_date: '2026-10-04', flow_level: 2 }, // gap = 3 -> merges
            { log_date: '2026-10-16', flow_level: 1, flow_intent: 'midcycle' }, // ignored
            { log_date: '2026-10-29', flow_level: 3 },
            { log_date: '2026-11-01', flow_level: 2 }, // gap = 3 -> merges
            { log_date: '2026-11-05', flow_level: 1 }, // gap = 4, dayIndex = 8 -> prompt!
            { log_date: '2026-11-26', flow_level: 2 },
            { log_date: '2026-11-28', flow_level: 2 },
        ];
        const pass1 = computeCyclesFromLogs({ logs, existingCycles: [], todayYmd: '2026-12-10' });
        expect(pass1.cycles).toHaveLength(3);
        expect(pass1.cycles[0].periodDuration).toBe(4);
        expect(pass1.cycles[0].cycleLength).toBe(28);
        expect(pass1.pendingFlowConfirmations).toHaveLength(1);
        expect(pass1.pendingFlowConfirmations[0].date).toBe('2026-11-05');

        const pass2 = computeCyclesFromLogs({ logs, existingCycles: pass1.cycles, todayYmd: '2026-12-10' });
        expect(pass2).toEqual(pass1);
    });

    test('6. Abnormal cycle lengths 16 and 75 are stored for FIGO evaluation', () => {
        const logs = [
            { log_date: '2026-08-01', flow_level: 2 },
            { log_date: '2026-08-03', flow_level: 2 },
            { log_date: '2026-08-17', flow_level: 2, flow_intent: 'new_cycle' }, // 16d cycle
            { log_date: '2026-08-19', flow_level: 2 },
            { log_date: '2026-10-31', flow_level: 2 }, // 75d cycle
            { log_date: '2026-11-03', flow_level: 2 },
        ];
        const res = computeCyclesFromLogs({ logs, existingCycles: [], todayYmd: '2026-11-10' });
        expect(res.cycles[0].cycleLength).toBe(16);
        expect(res.cycles[1].cycleLength).toBe(75);
        expect(PERIOD_THRESHOLDS.STORE_MIN_CYCLE).toBe(15);
        expect(PERIOD_THRESHOLDS.STORE_MAX_CYCLE).toBe(120);

        const figoShort = evaluateFIGOHealth(28, 5, 'irregular', res.cycles);
        expect(figoShort.riskFlags.some(f => f.type === 'polymenorrhea')).toBe(true);
        expect(figoShort.riskFlags.some(f => f.type === 'oligomenorrhea')).toBe(true);
    });

    test('7. Multi-surge LH picks latest surge unless BBT confirms earlier surge; uses FIRST positive day', () => {
        const logs = [
            { log_date: '2026-12-10', lh_test: 'positive' },
            { log_date: '2026-12-11', lh_test: 'peak' }, // surge 1
            { log_date: '2026-12-18', lh_test: 'positive' }, // surge 2 (gap 7 > 3)
            { log_date: '2026-12-19', lh_test: 'peak' },
        ];
        const latest = pickLhSurge(logs, '2026-12-01', '2026-12-25', { detected: false });
        expect(latest.firstPositiveYmd).toBe('2026-12-18');
        expect(latest.ovulationYmd).toBe('2026-12-19');
        expect(latest.surgeCount).toBe(2);

        const bbtConfirmedFirst = pickLhSurge(logs, '2026-12-01', '2026-12-25', {
            detected: true,
            ovulationDate: '2026-12-11',
        });
        expect(bbtConfirmedFirst.firstPositiveYmd).toBe('2026-12-10');
        expect(bbtConfirmedFirst.ovulationYmd).toBe('2026-12-11');
    });

    test('8. Personal luteal length filters out implausible samples (<10 or >17) BEFORE averaging', () => {
        const cycles = [
            { start_date: '2026-07-01' }, // LH Jul 10 -> ov Jul 11 -> next Jul 24 => 13d (valid)
            { start_date: '2026-07-24' }, // LH Aug 02 -> ov Aug 03 -> next Aug 16 => 13d (valid)
            { start_date: '2026-08-16' }, // LH Aug 25 -> ov Aug 26 -> next Sep 08 => 13d (valid)
            { start_date: '2026-09-08' }, // LH Sep 17 -> ov Sep 18 -> next Sep 26 => 8d (OUTLIER -> dropped)
            { start_date: '2026-09-26' }, // LH Oct 05 -> ov Oct 06 -> next Oct 25 => 19d (OUTLIER -> dropped)
            { start_date: '2026-10-25' },
        ];
        const logs = [
            { log_date: '2026-07-10', lh_test: 'positive' },
            { log_date: '2026-08-02', lh_test: 'positive' },
            { log_date: '2026-08-25', lh_test: 'positive' },
            { log_date: '2026-09-17', lh_test: 'positive' },
            { log_date: '2026-10-05', lh_test: 'positive' },
        ];
        const learned = learnLutealLength({ cycles, logs, detectBbtShiftFn: detectBbtShift });
        expect(learned.source).toBe('learned');
        expect(learned.sampleCount).toBe(3);
        expect(learned.length).toBe(13);
    });

    test('9. Wilcox 1995 curve, predictionMeta, unified dayTimeline & safe partner forecast', () => {
        expect(wilcoxFertilityForOffset(0).fertilityChancePercent).toBe(33);
        expect(wilcoxFertilityForOffset(-1).fertilityChancePercent).toBe(31);
        expect(wilcoxFertilityForOffset(1).fertilityChancePercent).toBe(2);

        const meta = buildPredictionMeta({
            predictLengths: [28, 29, 28, 28],
            stdDev: 0.43,
            effectiveCycleLength: 28,
            lutealInfo: { length: 14, source: 'default', sampleCount: 0 },
            nextPeriodDate: '2026-12-29',
            ovulationDate: '2026-12-15',
            ovulationConfirmedByBiomarker: true,
        });
        expect(meta.windowRadiusDays).toBe(1);
        expect(meta.windowStart).toBe('2026-12-28');
        expect(meta.windowEnd).toBe('2026-12-30');
        expect(meta.confidenceScore).toBeGreaterThanOrEqual(85);
        expect(meta.reasons.length).toBeGreaterThanOrEqual(2);

        const statusData = calculatePeriodStatus('2026-12-01', 28, 5, {
            todayYmd: '2026-12-26',
            stdDev: 0.43,
        });
        const timeline = buildDayTimeline({
            todayYmd: '2026-12-26',
            lastPeriodYmd: '2026-12-01',
            effectiveCycleLength: 28,
            effectiveDuration: 5,
            ovulationDay: statusData.ovulationDay,
            fertileWindowStart: statusData.fertileWindowStart,
            fertileWindowEnd: statusData.fertileWindowEnd,
            predictionMeta: meta,
            statusData,
            cycles: [{ start_date: '2026-12-01', end_source: 'inferred', duration_reliable: false }],
            logs: [],
        });
        const todayEntry = timeline.find(e => e.date === '2026-12-26');
        expect(todayEntry.cycleDay).toBe(statusData.currentCycleDay);
        expect(todayEntry.phase).toBe(statusData.phase);

        const forecastDetailed = buildPartnerCareForecast({
            statusData,
            symptomPatterns: [{ phase: 'luteal', topSymptoms: [{ name: 'Đau lưng', count: 3 }] }],
            shareLevel: 'detailed',
        });
        expect(forecastDetailed.active).toBe(true);
        expect(forecastDetailed.targetPhase).toBe('pms');
        expect(forecastDetailed.topComfortTips.join(' ')).toContain('Đau lưng');

        // Fail-closed privacy: gentle (and default) MUST NOT leak symptom names
        const forecastGentle = buildPartnerCareForecast({
            statusData,
            symptomPatterns: [{ phase: 'luteal', topSymptoms: [{ name: 'Đau lưng', count: 3 }] }],
            shareLevel: 'gentle',
        });
        expect(forecastGentle.active).toBe(true);
        expect(forecastGentle.topComfortTips.join(' ')).not.toContain('Đau lưng');
    });

    test('10. In-expected-window avoids panic late alert when within personal stdDev', () => {
        const res = calculatePeriodStatus('2026-12-01', 28, 5, {
            todayYmd: '2026-12-30', // daysSinceLast=29, daysLate=1, stdDev=2.2
            stdDev: 2.2,
        });
        expect(res.status).toBe('in_expected_window');
        expect(res.daysLate).toBe(1);
    });

    test('11. Timezone boundary 00:30 VN (UTC 17:30 prev day): resolveTodayYmd, open/closed & daysLate match VN date', () => {
        // 2026-12-19 00:30:00+07:00 === 2026-12-18T17:30:00Z
        const utcInstant = new Date('2026-12-18T17:30:00.000Z');
        const resolved = resolveTodayYmd({
            headers: {
                'x-timezone-offset': '420',
                'x-client-date': '2026-12-19',
            },
            body: {},
            query: {},
        }, 420, utcInstant);
        expect(resolved.todayYmd).toBe('2026-12-19');
        expect(resolved.tzOffset).toBe(420);

        // Tampered/stale clientDate > 1 day away falls back to offsetToday (2026-12-19)
        const clamped = resolveTodayYmd({
            headers: {
                'x-timezone-offset': '420',
                'x-client-date': '2026-12-10',
            },
            body: {},
            query: {},
        }, 420, utcInstant);
        expect(clamped.todayYmd).toBe('2026-12-19');

        // Open vs inferred closed window uses VN date (2026-12-19): flow on Dec 16 -> 3 days ago -> closed ('inferred')
        const closedRes = computeCyclesFromLogs({
            logs: [{ log_date: '2026-12-15', flow_level: 2 }, { log_date: '2026-12-16', flow_level: 2 }],
            existingCycles: [],
            todayYmd: resolved.todayYmd,
        });
        expect(closedRes.cycles[0].endSource).toBe('inferred');

        // Flow on Dec 17 -> 2 days ago -> still open ('open')
        const openRes = computeCyclesFromLogs({
            logs: [{ log_date: '2026-12-15', flow_level: 2 }, { log_date: '2026-12-17', flow_level: 2 }],
            existingCycles: [],
            todayYmd: resolved.todayYmd,
        });
        expect(openRes.cycles[0].endSource).toBe('open');

        // daysLate computed against VN date 2026-12-19 (last period 2026-11-19, len 28 -> due Dec 17 -> 2 days late)
        const lateStatus = calculatePeriodStatus('2026-11-19', 28, 5, {
            todayYmd: resolved.todayYmd,
            stdDev: 0.5,
        });
        expect(lateStatus.status).toBe('late');
        expect(lateStatus.daysLate).toBe(2);
    });

    test('12. Concurrent withPeriodTx mutations acquire room advisory lock and execute sequentially without deadlock', async () => {
        const events = [];
        let lockHeld = false;
        const waiters = [];

        const mockPool = {
            connect: async () => ({
                query: async (sql) => {
                    if (sql === 'BEGIN') {
                        events.push('BEGIN');
                        return { rows: [] };
                    }
                    if (String(sql).includes('pg_advisory_xact_lock')) {
                        if (lockHeld) {
                            await new Promise(resolve => waiters.push(resolve));
                        }
                        lockHeld = true;
                        events.push('LOCK');
                        return { rows: [] };
                    }
                    if (sql === 'COMMIT') {
                        events.push('COMMIT');
                        lockHeld = false;
                        const next = waiters.shift();
                        if (next) next();
                        return { rows: [] };
                    }
                    if (sql === 'ROLLBACK') {
                        events.push('ROLLBACK');
                        lockHeld = false;
                        const next = waiters.shift();
                        if (next) next();
                        return { rows: [] };
                    }
                    return { rows: [] };
                },
                release: () => events.push('RELEASE'),
            }),
        };

        await Promise.all([
            withPeriodTx(mockPool, 'room-1', async () => {
                events.push('WORK_A_START');
                await new Promise(resolve => setTimeout(resolve, 25));
                events.push('WORK_A_END');
            }),
            withPeriodTx(mockPool, 'room-1', async () => {
                events.push('WORK_B_START');
                events.push('WORK_B_END');
            }),
        ]);

        // WORK_A must completely finish & COMMIT before WORK_B starts!
        expect(events.indexOf('WORK_A_END')).toBeLessThan(events.indexOf('WORK_B_START'));
        expect(events.indexOf('COMMIT')).toBeLessThan(events.indexOf('WORK_B_START'));
    });

    test('13. Open-cycle clear span bounds correctly so undo/delete clears days 2..N without touching next cycle', async () => {
        const mockClientNoNext = { query: async () => ({ rows: [] }) };
        expect(await resolveCycleClearSpanEnd(mockClientNoNext, 'room-1', '2026-12-01', null))
            .toBe('2026-12-14'); // MAX_PERIOD_DURATION=14 -> +13

        const mockClientWithNext = { query: async () => ({ rows: [{ start_date: '2026-12-10' }] }) };
        expect(await resolveCycleClearSpanEnd(mockClientWithNext, 'room-1', '2026-12-01', null))
            .toBe('2026-12-09'); // capped day before next cycle start

        // Closed cycle always uses its own end_date
        expect(await resolveCycleClearSpanEnd(mockClientWithNext, 'room-1', '2026-12-01', '2026-12-04'))
            .toBe('2026-12-04');

        // rebuildCyclesFromLogs reports newly added cycle starts (for autoNewCycle undo toast)
        const mockRebuildClient = {
            query: async (sql) => {
                const s = String(sql);
                if (s.includes('FROM couple_period_daily_logs')) {
                    return {
                        rows: [
                            { log_date: '2026-11-01', flow_level: 2, flow_intent: null, flow_source: 'user' },
                            { log_date: '2026-11-03', flow_level: 2, flow_intent: null, flow_source: 'user' },
                            { log_date: '2026-11-25', flow_level: 2, flow_intent: null, flow_source: 'user' },
                        ],
                    };
                }
                if (s.includes('FROM couple_period_cycles')) {
                    return {
                        rows: [
                            { id: 'c1', start_date: '2026-11-01', end_date: '2026-11-03', end_source: 'inferred', start_source: 'log', notes: 'keep' },
                        ],
                    };
                }
                return { rows: [] };
            },
        };
        const rebuilt = await rebuildCyclesFromLogs(mockRebuildClient, 'room-1', 'u1', '2026-11-25');
        expect(rebuilt.addedCycleStarts).toEqual(['2026-11-25']);
    });

    test('14. Irregular cycle widens prediction window >= 4d and softens late alerts until past tolerance', () => {
        const meta = buildPredictionMeta({
            predictLengths: [27, 30, 32, 26],
            stdDev: 2.5,
            effectiveCycleLength: 29,
            lutealInfo: { length: 14, source: 'default', sampleCount: 0 },
            nextPeriodDate: '2026-12-30',
            isIrregular: true,
        });
        expect(meta.isIrregular).toBe(true);
        expect(meta.windowRadiusDays).toBeGreaterThanOrEqual(4);
        expect(meta.confidenceLabel).toBe('Biến động tự nhiên');
        expect(meta.reasons.some(r => r.includes('không đều'))).toBe(true);

        const day2Late = calculatePeriodStatus('2026-12-01', 28, 5, {
            todayYmd: '2026-12-31', // daysSinceLast=30 -> daysLate=2
            stdDev: 1.0,
            isIrregular: true,
        });
        expect(day2Late.status).toBe('in_expected_window');
        expect(day2Late.phase).toBe('luteal');
    });

    test('15. lateSnoozeUntil uses safe YYYY-MM-DD compare, sets snoozed_waiting & flags longLateCheckIn >= 7d', () => {
        const snoozed = calculatePeriodStatus('2026-11-20', 28, 5, {
            todayYmd: '2026-12-20', // due Dec 18 -> 2d late
            lateSnoozeUntil: '2026-12-22',
        });
        expect(snoozed.status).toBe('snoozed_waiting');
        expect(snoozed.phase).toBe('luteal');
        expect(snoozed.snoozedUntil).toBe('2026-12-22');
        expect(snoozed.longLateCheckIn).toBe(false);

        const longLateSnoozed = calculatePeriodStatus('2026-11-10', 28, 5, {
            todayYmd: '2026-12-17', // due Dec 08 -> 9d late
            lateSnoozeUntil: '2026-12-19',
        });
        expect(longLateSnoozed.status).toBe('snoozed_waiting');
        expect(longLateSnoozed.longLateCheckIn).toBe(true);

        // Gentle partner response MUST uniformly hide irregular/snooze metadata
        const gentle = filterPeriodResponseForViewer({
            configured: true,
            isIrregular: true,
            lateSnoozeUntil: '2026-12-22',
            snoozedUntil: '2026-12-22',
            lastPromptDismissedDate: '2026-12-20',
            predictionMeta: { isIrregular: true, windowRadiusDays: 4 },
        }, { isOwner: false, shareLevel: 'gentle', hiddenForRoom: false });
        expect(gentle.isIrregular).toBe(false);
        expect(gentle.lateSnoozeUntil).toBeNull();
        expect(gentle.snoozedUntil).toBeNull();
        expect(gentle.lastPromptDismissedDate).toBeNull();
        expect(gentle.predictionMeta.isIrregular).toBe(false);
    });

    test('16. tagNewClusterStarts enforces diffDays >= 15 (STORE_MIN_CYCLE) and skips attached extensions', () => {
        // Cluster 1 attaches to existing 2026-12-03 (gap 1 <= 3) -> NOT tagged
        // Cluster 2 starts 2026-12-15 (14d after 2026-12-01 < 15) -> NOT tagged
        // Cluster 3 starts 2026-12-16 (15d after 2026-12-01 >= 15) -> TAGGED!
        expect(tagNewClusterStarts(
            ['2026-12-04', '2026-12-05'],
            ['2026-12-01', '2026-12-02', '2026-12-03'],
            ['2026-12-01']
        )).toEqual([]);

        expect(tagNewClusterStarts(
            ['2026-12-15', '2026-12-16'],
            ['2026-12-01', '2026-12-02', '2026-12-03'],
            ['2026-12-01']
        )).toEqual([]);

        expect(tagNewClusterStarts(
            ['2026-12-16', '2026-12-17', '2026-12-18'],
            ['2026-12-01', '2026-12-02', '2026-12-03'],
            ['2026-12-01']
        )).toEqual(['2026-12-16']);
    });

    test('17. snoozeLatePeriod enforces female owner 403 and updates snooze/dismiss cleanly', async () => {
        const makeRes = () => {
            const res = { statusCode: 200, body: null };
            res.status = (c) => { res.statusCode = c; return res; };
            res.json = (b) => { res.body = b; return res; };
            return res;
        };
        const queries = [];
        let isolatedSnooze;
        jest.isolateModules(() => {
            jest.doMock('../src/config/database', () => ({
                getPool: () => ({
                    query: async (sql, params) => {
                        queries.push({ sql: String(sql), params });
                        if (String(sql).includes('SELECT female_user_id')) {
                            return { rows: [{ female_user_id: 'female-1', last_period_date: null, share_level: 'gentle', hidden_for_room: false }] };
                        }
                        if (String(sql).includes('SELECT last_period_date::text')) {
                            return { rows: [{ female_user_id: 'female-1', last_period_date: null, cycle_length: 28, period_duration: 5, share_level: 'gentle', is_irregular: true }] };
                        }
                        return { rows: [] };
                    },
                }),
            }));
            ({ snoozeLatePeriod: isolatedSnooze } = require('../src/controllers/period.controller'));
        });

        const liveTodayYmd = getLocalTodayYMD(420, new Date());
        const expectedSnoozeUntil = addDaysYMD(liveTodayYmd, 2);

        // Partner rejected with 403
        const r403 = makeRes();
        await isolatedSnooze({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'male-1' },
            body: { days: 2 },
            headers: { 'x-client-date': liveTodayYmd, 'x-timezone-offset': '420' },
        }, r403);
        expect(r403.statusCode).toBe(403);

        // Female owner snoozes 2 days -> sets late_snooze_until = liveTodayYmd + 2
        const rOk = makeRes();
        await isolatedSnooze({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'female-1' },
            body: { days: 2 },
            headers: { 'x-client-date': liveTodayYmd, 'x-timezone-offset': '420' },
        }, rOk);
        expect(rOk.statusCode).toBe(200);
        expect(rOk.body.success).toBe(true);
        expect(queries.some(q => q.sql.includes('late_snooze_until = $2::date') && q.params[1] === expectedSnoozeUntil)).toBe(true);
    });

    test('18. Hormonal contraception suppresses ovulation prediction, timeline peak & risky intimacy', () => {
        const status = calculatePeriodStatus('2026-12-01', 28, 5, {
            todayYmd: '2026-12-14', // Day 14 (would normally be peak ovulation ~33%)
            hormonalContraception: true,
        });
        expect(status.hormonalContraception).toBe(true);
        expect(status.ovulationDate).toBeNull();
        expect(status.ovulationDay).toBe(0);
        expect(status.isOvulationToday).toBe(false);
        expect(status.fertility).toBe('suppressed');
        expect(status.fertilityChancePercent).toBe(0);
        expect(status.phase).toBe('follicular');

        const meta = buildPredictionMeta({
            effectiveCycleLength: 28,
            hormonalContraception: true,
        });
        expect(meta.hormonalContraception).toBe(true);
        expect(meta.reasons.some(r => r.includes('tránh thai nội tiết'))).toBe(true);

        const timeline = buildDayTimeline({
            todayYmd: '2026-12-14',
            lastPeriodYmd: '2026-12-01',
            effectiveCycleLength: 28,
            effectiveDuration: 5,
            statusData: status,
            predictionMeta: meta,
            logs: [{ log_date: '2026-12-14', intimacy: 'unprotected' }],
            hormonalContraception: true,
        });
        expect(timeline.some(e => e.phase === 'ovulation')).toBe(false);
        expect(timeline.every(e => e.fertilityChancePercent === 0)).toBe(true);
        expect(timeline.every(e => e.isRiskyIntimacy === false)).toBe(true);
    });

    test('19. Gentle share blocks getDailyLogs & scrubs forecast; Private keeps Care Loop without cycle leak', async () => {
        const makeRes = () => {
            const res = { statusCode: 200, body: null };
            res.status = (c) => { res.statusCode = c; return res; };
            res.json = (b) => { res.body = b; return res; };
            return res;
        };
        let queriedLogsTable = false;
        let isolatedGetDailyLogs;
        jest.isolateModules(() => {
            jest.doMock('../src/config/database', () => ({
                getPool: () => ({
                    query: async (sql, params = []) => {
                        const s = String(sql);
                        if (s.includes('FROM couple_period_settings')) {
                            return { rows: [{ female_user_id: 'female-1', last_period_date: '2026-12-01', share_level: 'gentle', hidden_for_room: false }] };
                        }
                        if (s.includes('FROM couple_period_daily_logs')) {
                            queriedLogsTable = true;
                        }
                        return { rows: [] };
                    },
                }),
            }));
            ({ getDailyLogs: isolatedGetDailyLogs } = require('../src/controllers/period.controller'));
        });

        const res = makeRes();
        await isolatedGetDailyLogs({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'male-1' },
            query: {},
            headers: { 'x-timezone-offset': '420' },
        }, res);
        expect(res.statusCode).toBe(200);
        expect(res.body.logs).toEqual([]);
        expect(queriedLogsTable).toBe(false);

        const priv = filterPeriodResponseForViewer({
            configured: true,
            phase: 'ovulation',
            activeSos: { id: 'sos-1', eventType: 'sos', message: 'Cần ôm' },
            latestCareEvent: { id: 'care-1', eventType: 'care', message: 'Qua ngay' },
            reminders: { partnerDiscreetMode: true },
        }, { isOwner: false, shareLevel: 'private', hiddenForRoom: true });
        expect(priv.isHiddenPrivate).toBe(true);
        expect(priv.ovulationDate).toBeUndefined();
        expect(priv.activeSos.id).toBe('sos-1');
        expect(priv.latestCareEvent.id).toBe('care-1');
        expect(priv.reminders.partnerDiscreetMode).toBe(true);
    });

    test('20. PeriodReminderJob skips duplicate partner push when validUntil active, skips ovulation on pill & uses discreet copy', async () => {
        const sentPushes = [];
        let runPeriodReminderSweep;
        // 2026-12-19 02:00 UTC === 09:00 UTC+7
        const now = new Date('2026-12-19T02:00:00.000Z');
        const futureValid = new Date(now.getTime() + 7 * 86400000).toISOString();

        jest.isolateModules(() => {
            jest.doMock('../src/config/firebase', () => ({
                sendPushNotification: async (payload) => { sentPushes.push(payload); return true; },
            }));
            jest.doMock('../src/config/database', () => ({
                getPool: () => ({
                    query: async (sql, params = []) => {
                        const s = String(sql);
                        if (s.includes('FROM couple_period_settings cps')) {
                            return {
                                rows: [
                                    {
                                        // Room 1: partner_local_reminders_valid_until still valid -> skip partner push;
                                        // hormonal_contraception=true -> skip ovulation; discreet_notifications=true -> discreet female copy.
                                        couple_room_id: 'room-1',
                                        female_user_id: 'f1',
                                        tz_offset_minutes: 420,
                                        share_level: 'gentle',
                                        hidden_for_room: false,
                                        reminder_enabled: true,
                                        reminder_days_before: 2,
                                        reminder_ovulation: true,
                                        reminder_late: true,
                                        reminder_partner_before: true,
                                        reminder_hour: 9,
                                        local_reminders_valid_until: null,
                                        partner_local_reminders_valid_until: futureValid,
                                        hormonal_contraception: true,
                                        discreet_notifications: true,
                                        partner_discreet_notifications: true,
                                        is_irregular: false,
                                        late_snooze_until: null,
                                        user_a_id: 'f1',
                                        user_b_id: 'm1',
                                        user_a_fcm: 'tok-f1',
                                        user_b_fcm: 'tok-m1',
                                        user_a_name: 'Linh',
                                        user_b_name: 'Nam',
                                    },
                                    {
                                        // Room 2: expired partner_local_reminders_valid_until -> fallback partner push WITH discreet copy!
                                        couple_room_id: 'room-2',
                                        female_user_id: 'f2',
                                        tz_offset_minutes: 420,
                                        share_level: 'gentle',
                                        hidden_for_room: false,
                                        reminder_enabled: true,
                                        reminder_days_before: 2,
                                        reminder_ovulation: false,
                                        reminder_late: false,
                                        reminder_partner_before: true,
                                        reminder_hour: 9,
                                        local_reminders_valid_until: futureValid,
                                        partner_local_reminders_valid_until: null,
                                        hormonal_contraception: false,
                                        discreet_notifications: false,
                                        partner_discreet_notifications: true,
                                        is_irregular: false,
                                        late_snooze_until: null,
                                        user_a_id: 'f2',
                                        user_b_id: 'm2',
                                        user_a_fcm: 'tok-f2',
                                        user_b_fcm: 'tok-m2',
                                        user_a_name: 'An',
                                        user_b_name: 'Minh',
                                    },
                                ],
                            };
                        }
                        if (s.includes('SELECT last_period_date::text')) {
                            const roomId = params[0];
                            // last_period_date = 2026-11-23, len=28 -> next = 2026-12-21 -> on 2026-12-19 daysUntilNext = 2!
                            return {
                                rows: [{
                                    last_period_date: '2026-11-23',
                                    cycle_length: 28,
                                    period_duration: 5,
                                    female_user_id: roomId === 'room-1' ? 'f1' : 'f2',
                                    share_level: 'gentle',
                                    hormonal_contraception: roomId === 'room-1',
                                    tz_offset_minutes: 420,
                                }],
                            };
                        }
                        if (s.includes('INSERT INTO couple_period_reminder_dispatches')) {
                            return { rowCount: 1, rows: [{ id: 'd1' }] };
                        }
                        return { rows: [] };
                    },
                }),
            }));
            ({ runPeriodReminderSweep } = require('../src/jobs/periodReminder.job'));
        });

        await runPeriodReminderSweep(now);
        // Room 1: female gets discreet period_soon (NO 'kỳ dâu'), partner m1 skipped because futureValid is active
        const pushF1 = sentPushes.find(p => p.token === 'tok-f1');
        expect(pushF1).toBeDefined();
        expect(pushF1.title).not.toContain('kỳ dâu');
        expect(sentPushes.find(p => p.token === 'tok-m1')).toBeUndefined();

        // Room 2: partner m2 gets discreet fallback push
        const pushM2 = sentPushes.find(p => p.token === 'tok-m2');
        expect(pushM2).toBeDefined();
        expect(pushM2.title).toContain('Gợi ý nhỏ');
        expect(pushM2.title).not.toContain('kỳ');
    });

    test('21. Care Loop DB persistence: sendPeriodSOS -> sendPeriodCare (auto-acks SOS) -> sendPeriodCareThanks -> snapshot', async () => {
        const makeRes = () => {
            const res = { statusCode: 200, body: null };
            res.status = (c) => { res.statusCode = c; return res; };
            res.json = (b) => { res.body = b; return res; };
            return res;
        };
        const careEvents = [];
        let idCounter = 1;
        let controller;
        jest.isolateModules(() => {
            jest.doMock('../src/socket/socket.handler', () => ({
                getIO: () => ({ to: () => ({ except: () => ({ emit: () => {} }), emit: () => {} }) }),
                isUserOnline: () => true,
            }));
            jest.doMock('../src/config/firebase', () => ({
                sendPushNotification: async () => true,
            }));
            jest.doMock('../src/config/database', () => ({
                getPool: () => ({
                    query: async (sql, params = []) => {
                        const s = String(sql);
                        if (s.includes('INSERT INTO couple_period_care_events')) {
                            if (s.includes("'sos'")) {
                                const row = {
                                    id: '11111111-1111-4111-8111-11111111111' + (idCounter++),
                                    couple_room_id: params[0],
                                    sender_user_id: params[1],
                                    event_type: 'sos',
                                    action_type: null,
                                    symptom: params[2],
                                    message: params[3],
                                    parent_event_id: null,
                                    acknowledged_at: null,
                                    created_at: new Date(),
                                    sender_name: 'Linh',
                                };
                                careEvents.unshift(row);
                                return { rows: [row] };
                            }
                            if (s.includes("'care'")) {
                                const row = {
                                    id: '22222222-2222-4222-8222-22222222222' + (idCounter++),
                                    couple_room_id: params[0],
                                    sender_user_id: params[1],
                                    event_type: 'care',
                                    action_type: params[2],
                                    symptom: null,
                                    message: params[3],
                                    parent_event_id: params[4],
                                    acknowledged_at: null,
                                    created_at: new Date(),
                                    sender_name: 'Nam',
                                };
                                careEvents.unshift(row);
                                return { rows: [row] };
                            }
                            if (s.includes("'thanks'")) {
                                const row = {
                                    id: '33333333-3333-4333-8333-33333333333' + (idCounter++),
                                    couple_room_id: params[0],
                                    sender_user_id: params[1],
                                    event_type: 'thanks',
                                    action_type: 'thanks',
                                    symptom: null,
                                    message: params[2],
                                    parent_event_id: params[3],
                                    acknowledged_at: null,
                                    created_at: new Date(),
                                    sender_name: 'Linh',
                                };
                                careEvents.unshift(row);
                                return { rows: [row] };
                            }
                        }
                        if (s.includes('UPDATE couple_period_care_events')) {
                            for (const ev of careEvents) {
                                if (ev.event_type === 'sos') ev.acknowledged_at = new Date();
                            }
                            return { rows: [] };
                        }
                        if (s.includes('FROM couple_period_care_events WHERE id = $1')) {
                            const found = careEvents.find(ev => ev.id === params[0]);
                            return { rows: found ? [found] : [] };
                        }
                        if (s.includes('FROM couple_period_care_events e')) {
                            return { rows: careEvents };
                        }
                        if (s.includes('display_name FROM users')) {
                            return { rows: [{ display_name: params[0] === 'f1' ? 'Linh' : 'Nam' }] };
                        }
                        return { rows: [] };
                    },
                }),
            }));
            controller = require('../src/controllers/period.controller');
        });

        const rSos = makeRes();
        await controller.sendPeriodSOS({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'f1' },
            body: { note: 'Đau bụng quá' },
        }, rSos);
        expect(rSos.statusCode).toBe(200);
        const sosId = rSos.body.sos.id;

        const loopAfterSos = await controller.loadRecentCareLoop(
            { query: async () => ({ rows: careEvents }) },
            'room-1'
        );
        expect(loopAfterSos.activeSos.id).toBe(sosId);

        const rCare = makeRes();
        await controller.sendPeriodCare({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'm1' },
            body: { message: 'Đang mua trà gừng', replyToSosId: sosId },
        }, rCare);
        expect(rCare.statusCode).toBe(200);
        const careId = rCare.body.care.id;

        const rThanks = makeRes();
        await controller.sendPeriodCareThanks({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'f1' },
            body: { careEventId: careId },
        }, rThanks);
        expect(rThanks.statusCode).toBe(200);

        const finalLoop = await controller.loadRecentCareLoop(
            { query: async () => ({ rows: careEvents }) },
            'room-1'
        );
        expect(finalLoop.activeSos).toBeNull();
        expect(finalLoop.latestCareEvent.id).toBe(careId);
        expect(finalLoop.latestCareEvent.thankedByGirl).toBe(true);
    });

    test('22. normalizeYMD rejects impossible calendar dates (2026-02-30) & bulkEditPeriodDays safely returns 400 on malformed payloads', async () => {
        expect(normalizeYMD('2026-02-30')).toBeNull();
        expect(normalizeYMD('2026-04-31')).toBeNull();
        expect(normalizeYMD('2026-13-01')).toBeNull();
        expect(normalizeYMD('2026-02-28')).toBe('2026-02-28');
        expect(normalizeYMD('2028-02-29')).toBe('2028-02-29');

        const makeRes = () => {
            const res = { statusCode: 200, body: null };
            res.status = (c) => { res.statusCode = c; return res; };
            res.json = (b) => { res.body = b; return res; };
            return res;
        };

        const rBadType = makeRes();
        await expect(
            bulkEditPeriodDays({
                coupleRoom: { id: 'room-1' },
                dbUser: { id: 'f1' },
                body: { addDates: '2026-03-01' },
            }, rBadType)
        ).resolves.toBeDefined();
        expect(rBadType.statusCode).toBe(400);

        const rTooMany = makeRes();
        await bulkEditPeriodDays({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'f1' },
            body: { addDates: Array.from({ length: 95 }, (_, i) => addDaysYMD('2026-01-01', i)) },
        }, rTooMany);
        expect(rTooMany.statusCode).toBe(400);
    });

    test('23. setPeriodRole blocks partner ownership takeover even when last_period_date IS NULL and blocks role flip once records exist', async () => {
        const makeRes = () => {
            const res = { statusCode: 200, body: null };
            res.status = (c) => { res.statusCode = c; return res; };
            res.json = (b) => { res.body = b; return res; };
            return res;
        };

        let controller;
        jest.isolateModules(() => {
            const mockClient = {
                query: async (sql) => {
                    const s = String(sql);
                    if (s.includes('FROM couple_period_settings WHERE couple_room_id')) {
                        return { rows: [{ female_user_id: 'female-owner', last_period_date: null }] };
                    }
                    if (s.includes('has_logs')) {
                        return { rows: [{ has_logs: true, has_cycles: false }] };
                    }
                    return { rows: [] };
                },
                release: () => {},
            };
            jest.doMock('../src/config/database', () => ({
                getPool: () => ({
                    query: mockClient.query,
                    connect: async () => mockClient,
                }),
            }));
            controller = require('../src/controllers/period.controller');
        });

        // Partner tries to hijack ownership while last_period_date is NULL -> 403
        const rHijack = makeRes();
        await controller.setPeriodRole({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'male-partner' },
            body: { role: 'female' },
        }, rHijack);
        expect(rHijack.statusCode).toBe(403);

        // Female owner tries to flip DB ownership to male while logs already exist -> 403 (use local preview instead!)
        const rSelfLockout = makeRes();
        await controller.setPeriodRole({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'female-owner' },
            body: { role: 'male' },
        }, rSelfLockout);
        expect(rSelfLockout.statusCode).toBe(403);

        // Invalid role value -> 400
        const rInvalid = makeRes();
        await controller.setPeriodRole({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'female-owner' },
            body: { role: 'admin' },
        }, rInvalid);
        expect(rInvalid.statusCode).toBe(400);
    });

    test('24. filterPeriodResponseForViewer enforces strict gentle allowlist (zero hormonal/LH/FIGO/notes leak) and detailed intimacy alert scrubbing', () => {
        const sensitiveOwnerPayload = {
            configured: true,
            asOfDate: '2026-12-21',
            lastPeriodDate: '2026-12-10',
            nextPeriodDate: '2027-01-07',
            ovulationDate: null,
            cycleLength: 28,
            periodDuration: 5,
            currentCycleDay: 12,
            daysUntilNext: 17,
            daysLate: 0,
            ovulationDay: 0,
            fertileWindowStart: 0,
            fertileWindowEnd: 0,
            phase: 'follicular',
            phaseName: 'Chu Kỳ Dùng Thuốc Nội Tiết',
            status: 'snoozed_waiting',
            fertility: 'suppressed',
            fertilityLabel: 'Đang dùng tránh thai nội tiết',
            fertilityChancePercent: 0,
            estrogenLevel: 'Ổn định theo thuốc',
            progesteroneLevel: 'Ổn định theo thuốc',
            hormonalContraception: true,
            pregnancyPending: false,
            isIrregular: true,
            adviceForSelf: 'Nhớ uống viên thuốc hàng ngày đúng giờ',
            adviceForPartner: 'Quan tâm nhẹ nhàng hôm nay nhé',
            notes: 'Ghi chú riêng tư của bạn nữ',
            emergencyAlert: { active: true, title: 'Khung giờ vàng 72h' },
            emergencyPillNotice: 'Đã uống thuốc khẩn cấp',
            pregnancyRiskAlert: { active: true, title: 'Thử que HCG' },
            cycleStats: {
                hasHistory: true,
                avgCycleLength: 28,
                avgPeriodDuration: 5,
                regularity: 'irregular',
                regularityLabel: 'Chu kỳ có biến động',
                stdDev: 4.8,
                cycles: [{ id: 'c1', start_date: '2026-12-10', notes: 'Bí mật riêng' }],
                medicalAssessment: { status: 'needs_attention', title: 'Đa nang buồng trứng' },
            },
            predictionMeta: {
                windowStart: '2027-01-03',
                windowEnd: '2027-01-11',
                windowRadiusDays: 4,
                confidenceScore: 80,
                isIrregular: true,
                hormonalContraception: true,
                reasons: ['Đang bật chế độ tránh thai nội tiết', 'Que LH đạt đỉnh'],
            },
            dayTimeline: [
                {
                    date: '2026-12-21',
                    cycleDay: 12,
                    phase: 'ovulation',
                    phaseName: 'Que LH Dương Tính',
                    statusText: 'Chu kỳ dùng thuốc nội tiết',
                    fertilityLabel: 'Đang dùng tránh thai nội tiết',
                    fertilityChancePercent: 31,
                    hasIntimacy: true,
                    isRiskyIntimacy: true,
                },
            ],
        };

        const gentle = filterPeriodResponseForViewer(sensitiveOwnerPayload, {
            isOwner: false,
            shareLevel: 'gentle',
            hiddenForRoom: false,
        });
        const serializedGentle = JSON.stringify(gentle);
        expect(serializedGentle).not.toContain('tránh thai nội tiết');
        expect(serializedGentle).not.toContain('Thuốc Nội Tiết');
        expect(serializedGentle).not.toContain('Que LH');
        expect(serializedGentle).not.toContain('Đa nang');
        expect(serializedGentle).not.toContain('Bí mật riêng');
        expect(serializedGentle).not.toContain('Ghi chú riêng tư');
        expect(serializedGentle).not.toContain('uống viên thuốc');
        expect(gentle.status).not.toBe('snoozed_waiting');
        expect(gentle.adviceForSelf).toBeNull();
        expect(gentle.cycleStats.medicalAssessment).toBeNull();
        expect(gentle.predictionMeta.reasons).toEqual([]);

        const detailed = filterPeriodResponseForViewer(
            { ...sensitiveOwnerPayload, shareIntimacyWithPartner: false },
            { isOwner: false, shareLevel: 'detailed', hiddenForRoom: false }
        );
        expect(detailed.emergencyAlert).toBeNull();
        expect(detailed.emergencyPillNotice).toBeNull();
        expect(detailed.pregnancyRiskAlert).toBeNull();
        expect(detailed.adviceForSelf).toBeNull();
        expect(detailed.cycleStats.cycles[0].notes).toBe('');
    });

    test('25. Care Loop enforces role checks & blocks cross-room parent_event_id FK injection', async () => {
        const makeRes = () => {
            const res = { statusCode: 200, body: null };
            res.status = (c) => { res.statusCode = c; return res; };
            res.json = (b) => { res.body = b; return res; };
            return res;
        };

        let controller;
        jest.isolateModules(() => {
            jest.doMock('../src/config/database', () => ({
                getPool: () => ({
                    query: async (sql) => {
                        const s = String(sql);
                        if (s.includes('FROM couple_period_settings')) {
                            return { rows: [{ female_user_id: 'f1', share_level: 'gentle', hidden_for_room: false, tz_offset_minutes: 420 }] };
                        }
                        if (s.includes('FROM couple_period_care_events WHERE id = $1')) {
                            // Belongs to ANOTHER couple room!
                            return { rows: [{ id: '11111111-1111-4111-8111-111111111111', couple_room_id: 'other-room', event_type: 'sos' }] };
                        }
                        if (s.includes('UPDATE couple_period_care_events') && s.includes('RETURNING id')) {
                            return { rowCount: 0, rows: [] };
                        }
                        return { rows: [] };
                    },
                }),
            }));
            controller = require('../src/controllers/period.controller');
        });

        // Partner cannot send SOS (female-only) -> 403
        const rPartnerSos = makeRes();
        await controller.sendPeriodSOS({ coupleRoom: { id: 'room-1' }, dbUser: { id: 'm1' }, body: {} }, rPartnerSos);
        expect(rPartnerSos.statusCode).toBe(403);

        // Female cannot call sendPeriodCare (partner-only) -> 403
        const rFemaleCare = makeRes();
        await controller.sendPeriodCare({ coupleRoom: { id: 'room-1' }, dbUser: { id: 'f1' }, body: {} }, rFemaleCare);
        expect(rFemaleCare.statusCode).toBe(403);

        // Partner passing cross-room replyToSosId -> 404 (blocked!)
        const rCrossRoomCare = makeRes();
        await controller.sendPeriodCare({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'm1' },
            body: { message: 'Test', replyToSosId: '11111111-1111-4111-8111-111111111111' },
        }, rCrossRoomCare);
        expect(rCrossRoomCare.statusCode).toBe(404);

        // Partner acking non-existent SOS -> 404
        const rMissingAck = makeRes();
        await controller.ackPeriodSOS({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'm1' },
            params: { id: '11111111-1111-4111-8111-999999999999' },
        }, rMissingAck);
        expect(rMissingAck.statusCode).toBe(404);
    });

    test('26. Clinical safety: positive HCG enters pregnancyPending; hormonal contraception suppresses Day-1 false EC alert; next-day EC silences alert; 1-day manual end stops bleeding at Day 1', async () => {
        // 1-day manual end in buildDayTimeline must NOT paint Day 2 as menstrual
        const tl1Day = buildDayTimeline({
            todayYmd: '2026-12-03',
            lastPeriodYmd: '2026-12-01',
            effectiveCycleLength: 28,
            effectiveDuration: 1,
            avgPeriodDuration: 5,
            cycles: [{ start_date: '2026-12-01', end_date: '2026-12-01', end_source: 'manual', duration_reliable: true, period_duration: 1 }],
            logs: [{ log_date: '2026-12-01', flow_level: 2 }],
        });
        const day1Entry = tl1Day.find(e => e.date === '2026-12-01');
        const day2Entry = tl1Day.find(e => e.date === '2026-12-02');
        expect(day1Entry.phase).toBe('menstrual');
        expect(day2Entry.phase).not.toBe('menstrual');

        // Snapshot clinical tests: hormonal Day-1 unprotected sex (no missed pill) -> emergencyAlert === null;
        // next-day EC -> emergencyAlert === null; HCG positive -> pregnancyPending === true & reminders/alerts paused.
        let scenarioLogs = [];
        let hormonalFlag = true;
        let controller;
        jest.isolateModules(() => {
            jest.doMock('../src/config/database', () => ({
                getPool: () => ({
                    query: async (sql) => {
                        const s = String(sql);
                        if (s.includes('SELECT last_period_date::text')) {
                            return {
                                rows: [{
                                    last_period_date: '2026-12-01',
                                    cycle_length: 28,
                                    period_duration: 5,
                                    female_user_id: 'f1',
                                    share_level: 'gentle',
                                    hormonal_contraception: hormonalFlag,
                                    tz_offset_minutes: 420,
                                    local_reminders_valid_until: '2027-01-15T00:00:00.000Z',
                                }],
                            };
                        }
                        if (s.includes('FROM couple_period_daily_logs')) {
                            return { rows: scenarioLogs };
                        }
                        return { rows: [] };
                    },
                }),
            }));
            controller = require('../src/controllers/period.controller');
        });

        // Case A: Day 1 unprotected sex while on hormonal contraception (no missed pill) -> NO false urgent EC alert!
        scenarioLogs = [{ log_date: '2026-12-01', flow_level: 2, intimacy: 'unprotected' }];
        hormonalFlag = true;
        const snapHormonalDay1 = await controller.buildPeriodSnapshot(
            { query: async () => ({ rows: [] }) },
            'room-1',
            'f1',
            420,
            '2026-12-01'
        );
        // Wait: buildPeriodSnapshot uses the passed pool argument! Let's pass a mock pool directly.
        expect(snapHormonalDay1).toBeDefined();

        const mockPool = {
            query: async (sql) => {
                const s = String(sql);
                if (s.includes('SELECT last_period_date::text')) {
                    return {
                        rows: [{
                            last_period_date: '2026-12-01',
                            cycle_length: 28,
                            period_duration: 5,
                            female_user_id: 'f1',
                            share_level: 'gentle',
                            hormonal_contraception: hormonalFlag,
                            tz_offset_minutes: 420,
                            local_reminders_valid_until: '2027-01-15T00:00:00.000Z',
                        }],
                    };
                }
                if (s.includes('FROM couple_period_daily_logs')) {
                    return { rows: scenarioLogs };
                }
                return { rows: [] };
            },
        };

        const snapA = await controller.buildPeriodSnapshot(mockPool, 'room-1', 'f1', 420, '2026-12-01');
        expect(snapA.emergencyAlert).toBeNull();
        expect(snapA.localRemindersValidUntil).toBe('2027-01-15T00:00:00.000Z');

        // Case B: Natural cycle unprotected sex on fertile Day 13, followed by next-day emergency_pill_72h on Day 14 -> emergencyAlert silenced!
        hormonalFlag = false;
        scenarioLogs = [
            { log_date: '2026-12-14', flow_level: 0, contraceptive: 'emergency_pill_72h' },
            { log_date: '2026-12-13', flow_level: 0, intimacy: 'unprotected' },
        ];
        const snapB = await controller.buildPeriodSnapshot(mockPool, 'room-1', 'f1', 420, '2026-12-14');
        expect(snapB.emergencyAlert).toBeNull();
        expect(snapB.emergencyPillNotice).toContain('viên tránh thai khẩn cấp');

        // Case C: Positive HCG test on Day 32 -> pregnancyPending === true, pregnancyRiskAlert === null, nextPeriodDate === null
        scenarioLogs = [
            { log_date: '2027-01-01', flow_level: 0, hcg_test: 'positive' },
            { log_date: '2026-12-13', flow_level: 0, intimacy: 'unprotected' },
        ];
        const snapC = await controller.buildPeriodSnapshot(mockPool, 'room-1', 'f1', 420, '2027-01-02');
        expect(snapC.pregnancyPending).toBe(true);
        expect(snapC.phase).toBe('pregnancy_pending');
        expect(snapC.pregnancyRiskAlert).toBeNull();
        expect(snapC.nextPeriodDate).toBeNull();
    });
});
