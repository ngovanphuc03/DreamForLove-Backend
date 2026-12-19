const express = require('express');
const router = express.Router();
const { verifyAuth } = require('../middleware/auth.middleware');
const { requireCouple } = require('../middleware/couple.middleware');
const {
    getPeriodData,
    updatePeriodSettings,
    updatePeriodReminders,
    ackLocalReminders,
    snoozeLatePeriod,
    sendPeriodSOS,
    sendPeriodCare,
    setPeriodRole,
    getDailyLogs,
    upsertDailyLog,
    resolvePendingFlow,
    deleteDailyLog,
    getCycleHistory,
    toggleCycleStart,
    toggleCycleEnd,
    bulkEditPeriodDays,
    deleteCycle,
} = require('../controllers/period.controller');

// All routes require authentication and active couple room
router.use(verifyAuth, requireCouple);

router.get('/', getPeriodData);
router.put('/', updatePeriodSettings);
router.put('/reminders', updatePeriodReminders);
router.put('/reminders/ack', ackLocalReminders);
router.post('/snooze-late', snoozeLatePeriod);
router.post('/sos', sendPeriodSOS);
router.post('/care', sendPeriodCare);
router.post('/role', setPeriodRole);
router.get('/logs', getDailyLogs);
router.post('/log', upsertDailyLog);
router.post('/log/resolve-flow', resolvePendingFlow);
router.delete('/log/:date', deleteDailyLog);
router.get('/cycles', getCycleHistory);
router.post('/cycle/start', toggleCycleStart);
router.post('/cycle/end', toggleCycleEnd);
router.post('/cycles/bulk', bulkEditPeriodDays);
router.delete('/cycle/:id', deleteCycle);

module.exports = router;
