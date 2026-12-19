const {
    calculatePeriodStatus,
    evaluateFIGOHealth,
    detectBbtShift,
    groupPeriodDatesIntoCycles,
    computeSymptomPatterns,
    computeIntimacyAnalytics,
    buildClinicalAlerts,
    buildBbtSeries,
    buildCycleComparison,
    filterPeriodResponseForViewer,
    getLocalTodayYMD,
    diffDaysYMD,
    addDaysYMD,
} = require('../src/controllers/period.controller');

function localYMD(d) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

describe('Period Engine - Flo-Grade & FIGO Biorhythm', () => {
    test('1. Standard 28-day cycle test', () => {
        const today = new Date();
        const statusDay1 = calculatePeriodStatus(localYMD(today), 28, 5);
        expect(statusDay1.currentCycleDay).toBe(1);
        expect(statusDay1.phase).toBe('menstrual');
        expect(statusDay1.fertility).toBe('very_low');
        expect(statusDay1.ovulationDay).toBe(14);
    });

    test('2. 32-day cycle: Medical constant check', () => {
        const thirtyTwoDayStatus = calculatePeriodStatus(localYMD(new Date()), 32, 5);
        expect(thirtyTwoDayStatus.ovulationDay).toBe(18);
        expect(thirtyTwoDayStatus.fertileWindowStart).toBe(13);
        expect(thirtyTwoDayStatus.fertileWindowEnd).toBe(19);
    });

    test('3. 35-day cycle: Ovulation is 35 - 14 = 21', () => {
        const thirtyFiveDayStatus = calculatePeriodStatus(localYMD(new Date()), 35, 5);
        expect(thirtyFiveDayStatus.ovulationDay).toBe(21);
    });

    test('4. Overdue period test', () => {
        const overdueDate = new Date();
        overdueDate.setDate(overdueDate.getDate() - 35);
        const overdueStatus = calculatePeriodStatus(localYMD(overdueDate), 28, 5);
        expect(overdueStatus.phase).toBe('late');
        expect(overdueStatus.daysLate).toBe(7);
        expect(overdueStatus.currentCycleDay).toBe(36);
    });

    test('5. Ovulation day peak fertility test', () => {
        const ovDate = new Date();
        ovDate.setDate(ovDate.getDate() - 13);
        const ovStatus = calculatePeriodStatus(localYMD(ovDate), 28, 5);
        expect(ovStatus.currentCycleDay).toBe(14);
        expect(ovStatus.isOvulationToday).toBe(true);
        expect(ovStatus.fertility).toBe('peak');
        expect(ovStatus.fertilityChancePercent).toBe(33); // Wilcox 1995 NEJM ovulation peak
    });

    test('6. FIGO 2018: Normal healthy cycle assessment', () => {
        const assessment = evaluateFIGOHealth(28, 5, 'regular', []);
        expect(assessment.status).toBe('healthy');
        expect(assessment.riskFlags.length).toBe(0);
    });

    test('7. FIGO 2018: Polymenorrhea detection (< 24 days)', () => {
        const assessment = evaluateFIGOHealth(22, 5, 'regular', []);
        expect(assessment.status).toBe('needs_attention');
        expect(assessment.riskFlags.some(f => f.type === 'polymenorrhea')).toBe(true);
    });

    test('8. FIGO 2018: Oligomenorrhea detection (> 38 days)', () => {
        const assessment = evaluateFIGOHealth(40, 5, 'regular', []);
        expect(assessment.status).toBe('needs_attention');
        expect(assessment.riskFlags.some(f => f.type === 'oligomenorrhea')).toBe(true);
    });

    test('9. FIGO 2018: Menorrhagia detection (> 8 days flow)', () => {
        const assessment = evaluateFIGOHealth(28, 9, 'regular', []);
        expect(assessment.status).toBe('alert');
        expect(assessment.riskFlags.some(f => f.type === 'menorrhagia')).toBe(true);
    });

    test('10. Vietnam UTC+7 early morning (01:00 VN = 18:00 UTC prev day) avoids off-by-one shift', () => {
        const utcInstant = new Date('2026-12-14T18:00:00.000Z'); // 2026-12-15 01:00 in UTC+7
        const vnToday = getLocalTodayYMD(420, utcInstant);
        expect(vnToday).toBe('2026-12-15');
        const status = calculatePeriodStatus('2026-12-01', 28, 5, { todayYmd: vnToday });
        expect(status.currentCycleDay).toBe(15);
        expect(diffDaysYMD('2026-12-01', '2026-12-15')).toBe(14);
        expect(addDaysYMD('2026-12-28', 4)).toBe('2027-01-01');
    });

    test('11. Dynamic Luteal Shift updates ovulation & nextPeriodDate when LH/BBT shifts late', () => {
        // Last period 2026-12-01, baseline 28d cycle, but ovulation confirmed on Day 18 (2026-12-18)
        const shifted = calculatePeriodStatus('2026-12-01', 28, 5, {
            todayYmd: '2026-12-19',
            biomarkerOvulationYmd: '2026-12-18',
            lutealLength: 14,
            trackingGoal: 'avoid_pregnancy',
        });
        expect(shifted.isDynamicShifted).toBe(true);
        expect(shifted.ovulationDay).toBe(18);
        expect(shifted.cycleLength).toBe(32);
        expect(shifted.nextPeriodDate).toBe('2027-01-02');
        expect(shifted.trackingGoal).toBe('avoid_pregnancy');
        expect(shifted.estrogenScore).toBeGreaterThan(0.5);
    });

    test('12. detectBbtShift excludes fever spikes (>37.5C) and detects true sustained thermal shift', () => {
        const feverLogs = [
            { log_date: '2026-12-06', temperature: '36.3' },
            { log_date: '2026-12-07', temperature: '36.4' },
            { log_date: '2026-12-08', temperature: '36.3' },
            { log_date: '2026-12-09', temperature: '36.4' },
            { log_date: '2026-12-10', temperature: '36.3' },
            { log_date: '2026-12-11', temperature: '38.1' }, // Fever -> ignored
            { log_date: '2026-12-12', temperature: '38.2' }, // Fever -> ignored
            { log_date: '2026-12-13', temperature: '36.4' },
        ];
        expect(detectBbtShift(feverLogs).detected).toBe(false);

        const trueShiftLogs = [
            { log_date: '2026-12-06', temperature: '36.3' },
            { log_date: '2026-12-07', temperature: '36.4' },
            { log_date: '2026-12-08', temperature: '36.3' },
            { log_date: '2026-12-09', temperature: '36.4' },
            { log_date: '2026-12-10', temperature: '36.3' },
            { log_date: '2026-12-11', temperature: '36.7' },
            { log_date: '2026-12-12', temperature: '36.8' },
            { log_date: '2026-12-13', temperature: '36.8' },
        ];
        const res = detectBbtShift(trueShiftLogs);
        expect(res.detected).toBe(true);
        expect(res.ovulationDate).toBe('2026-12-10');
    });

    test('13. groupPeriodDatesIntoCycles clusters consecutive multi-day selection accurately', () => {
        const groups = groupPeriodDatesIntoCycles([
            '2026-11-01', '2026-11-02', '2026-11-04', '2026-11-05', // 1-day pause stays same cycle (5d)
            '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', // 28 days later (4d)
        ]);
        expect(groups.length).toBe(2);
        expect(groups[0]).toEqual({
            startDate: '2026-11-01',
            endDate: '2026-11-05',
            periodDuration: 5,
            cycleLength: 28,
        });
        expect(groups[1]).toEqual({
            startDate: '2026-11-29',
            endDate: '2026-12-02',
            periodDuration: 4,
            cycleLength: null,
        });
    });

    test('14. filterPeriodResponseForViewer enforces strict privacy for partner across private & gentle', () => {
        const sensitivePayload = {
            configured: true,
            phase: 'ovulation',
            lastPeriodDate: '2026-12-01',
            femaleUserId: 'female-1',
            emergencyAlert: { active: true },
            pregnancyRiskAlert: { active: true },
            symptomPatterns: [{ phase: 'menstrual' }],
            notes: 'Private note',
        };

        const priv = filterPeriodResponseForViewer(sensitivePayload, {
            isOwner: false,
            shareLevel: 'private',
            hiddenForRoom: true,
        });
        expect(priv.isHiddenPrivate).toBe(true);
        expect(priv.lastPeriodDate).toBeUndefined();
        expect(priv.emergencyAlert).toBeUndefined();

        const gentle = filterPeriodResponseForViewer(sensitivePayload, {
            isOwner: false,
            shareLevel: 'gentle',
            hiddenForRoom: false,
        });
        expect(gentle.isHiddenPrivate).toBe(false);
        expect(gentle.phase).toBe('ovulation');
        expect(gentle.emergencyAlert).toBeNull();
        expect(gentle.pregnancyRiskAlert).toBeNull();
        expect(gentle.notes).toBe('');

        const ownerView = filterPeriodResponseForViewer(sensitivePayload, {
            isOwner: true,
            shareLevel: 'private',
            hiddenForRoom: true,
        });
        expect(ownerView.isHiddenPrivate).toBe(false);
        expect(ownerView.emergencyAlert).toEqual({ active: true });
    });

    test('15. computeSymptomPatterns aggregates recurring phase patterns cleanly', () => {
        const patterns = computeSymptomPatterns(
            [
                { log_date: '2026-12-01', flow_level: 3, symptoms: ['Đau bụng', 'Đau lưng'], moods: ['Mệt mỏi'] },
                { log_date: '2026-12-02', flow_level: 2, symptoms: ['Đau bụng'], moods: ['Mệt mỏi', 'Nhạy cảm'] },
                { log_date: '2026-12-14', flow_level: 0, lh_test: 'peak', symptoms: ['Thèm ngọt'], moods: ['Yêu đời'] },
            ],
            [{ start_date: '2026-12-01', cycle_length: 28, period_duration: 5 }],
            28,
            5
        );
        expect(patterns.length).toBe(2);
        expect(patterns[0].phase).toBe('menstrual');
        expect(patterns[0].topSymptoms[0]).toEqual({ name: 'Đau bụng', count: 2 });
        expect(patterns[0].topMoods[0]).toEqual({ name: 'Mệt mỏi', count: 2 });
    });

    test('16. computeIntimacyAnalytics counts safety ratios, fertile hits & dyspareunia accurately', () => {
        const logs = [
            { log_date: '2026-12-01', intimacy_details: { activity: 'protected', libido: 'normal' } },
            { log_date: '2026-12-10', intimacy_details: { activity: 'unprotected', libido: 'high', painDuringSex: true } },
            { log_date: '2026-12-12', intimacy_details: { activity: 'withdrawal', libido: 'high', painDuringSex: true } },
            { log_date: '2026-12-14', intimacy_details: { activity: 'sensual' } },
        ];
        const stats = computeIntimacyAnalytics(logs, '2026-12-01', 9, 15);
        expect(stats.cycleTotal).toBe(4);
        expect(stats.last90DaysTotal).toBe(4);
        expect(stats.protectedCount).toBe(1);
        expect(stats.unprotectedCount).toBe(1);
        expect(stats.withdrawalCount).toBe(1);
        expect(stats.fertileWindowCount).toBe(3); // cycle days 10, 12, 14 in [9..15]
        expect(stats.highLibidoDays).toBe(2);
        expect(stats.painDuringSexCount).toBe(2);
        expect(stats.lastIntimacyDate).toBe('2026-12-14');
    });

    test('17. buildClinicalAlerts detects missed pill, antibiotic interaction, abnormal discharge, dyspareunia & HCG', () => {
        const todayYmd = '2026-12-15';
        const logs = [
            {
                log_date: '2026-12-14',
                pill_status: 'missed',
                contraceptive: 'pill',
                supplements: ['Kháng sinh'],
                discharge_details: { type: 'clumpy_white', abnormal: true },
                intimacy_details: { painDuringSex: true },
                hcg_test: 'positive',
            },
            {
                log_date: '2026-12-02',
                intimacy_details: { painDuringSex: true },
            },
        ];
        const alerts = buildClinicalAlerts(logs, {}, '2026-12-01', todayYmd);
        const kinds = alerts.map(a => a.kind);
        expect(kinds).toContain('missed_pill');
        expect(kinds).toContain('antibiotic_pill_interaction');
        expect(kinds).toContain('abnormal_discharge');
        expect(kinds).toContain('recurrent_dyspareunia');
        expect(kinds).toContain('hcg_positive');
    });

    test('18. buildBbtSeries sorts chronologically and marks fever (>37.5C)', () => {
        const series = buildBbtSeries([
            { log_date: '2026-12-05', temperature: '38.1' },
            { log_date: '2026-12-02', temperature: '36.4' },
            { log_date: '2026-12-03', temperature: '36.75' },
        ], '2026-12-01');
        expect(series.length).toBe(3);
        expect(series[0]).toEqual({ date: '2026-12-02', cycleDay: 2, temp: 36.4, isFever: false });
        expect(series[2]).toEqual({ date: '2026-12-05', cycleDay: 5, temp: 38.1, isFever: true });
    });

    test('19. buildCycleComparison builds phase splits & intimacy counts for recent 6 cycles', () => {
        const cycles = [
            { id: 'c1', start_date: '2026-10-01', end_date: '2026-10-05', cycle_length: 28, period_duration: 5 },
            { id: 'c2', start_date: '2026-10-29', end_date: '2026-11-02', cycle_length: 30, period_duration: 5 },
        ];
        const logs = [
            { log_date: '2026-10-14', intimacy: 'protected' },
            { log_date: '2026-11-10', intimacy: 'unprotected' },
            { log_date: '2026-11-15', intimacy: 'protected' },
        ];
        const strips = buildCycleComparison(cycles, logs, 28, 5);
        expect(strips.length).toBe(2);
        expect(strips[0].cycleLength).toBe(28);
        expect(strips[0].ovulationDay).toBe(14);
        expect(strips[0].intimacyCount).toBe(1);
        expect(strips[1].intimacyCount).toBe(2);
    });

    test('20. filterPeriodResponseForViewer strips owner-only clinicalAlerts, bbtSeries, intimacyAnalytics & intimacyCount for partner', () => {
        const payload = {
            configured: true,
            phase: 'ovulation',
            shareIntimacyWithPartner: true,
            clinicalAlerts: [{ id: 'a1', kind: 'hcg_positive' }],
            bbtSeries: [{ date: '2026-12-10', temp: 36.6 }],
            intimacyAnalytics: { cycleTotal: 3 },
            cycleComparison: [{ id: 'c1', cycleLength: 28, periodDuration: 5, ovulationDay: 14, fertileStart: 9, fertileEnd: 15, intimacyCount: 4 }],
        };
        const partnerDetailed = filterPeriodResponseForViewer(payload, { isOwner: false, shareLevel: 'detailed', hiddenForRoom: false });
        expect(partnerDetailed.clinicalAlerts).toEqual([]);
        expect(partnerDetailed.bbtSeries).toEqual([]);
        expect(partnerDetailed.intimacyAnalytics).toBeNull();
        expect(partnerDetailed.cycleComparison[0].intimacyCount).toBeUndefined();

        const partnerGentle = filterPeriodResponseForViewer(payload, { isOwner: false, shareLevel: 'gentle', hiddenForRoom: false });
        expect(partnerGentle.shareIntimacyWithPartner).toBe(false);
        expect(partnerGentle.clinicalAlerts).toEqual([]);
        expect(partnerGentle.intimacyAnalytics).toBeNull();
    });
});
