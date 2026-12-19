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
} = require('../src/services/periodCycleEngine');
const { detectBbtShift, evaluateFIGOHealth, calculatePeriodStatus } = require('../src/controllers/period.controller');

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
});
