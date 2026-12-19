'use strict';

const {
    PERIOD_THRESHOLDS,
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

        const forecast = buildPartnerCareForecast({
            statusData,
            symptomPatterns: [{ phase: 'luteal', topSymptoms: [{ name: 'Đau lưng', count: 3 }] }],
        });
        expect(forecast.active).toBe(true);
        expect(forecast.targetPhase).toBe('pms');
        expect(forecast.topComfortTips.join(' ')).toContain('Đau lưng');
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

        // Partner rejected with 403
        const r403 = makeRes();
        await isolatedSnooze({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'male-1' },
            body: { days: 2 },
            headers: { 'x-client-date': '2026-12-19', 'x-timezone-offset': '420' },
        }, r403);
        expect(r403.statusCode).toBe(403);

        // Female owner snoozes 2 days -> sets late_snooze_until = 2026-12-21
        const rOk = makeRes();
        await isolatedSnooze({
            coupleRoom: { id: 'room-1' },
            dbUser: { id: 'female-1' },
            body: { days: 2 },
            headers: { 'x-client-date': '2026-12-19', 'x-timezone-offset': '420' },
        }, rOk);
        expect(rOk.statusCode).toBe(200);
        expect(rOk.body.success).toBe(true);
        expect(queries.some(q => q.sql.includes('late_snooze_until = $2::date') && q.params[1] === '2026-12-21')).toBe(true);
    });
});
