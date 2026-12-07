const express = require('express');
const router = express.Router();
const { body, query } = require('express-validator');
const { verifyAuth } = require('../middleware/auth.middleware');
const { requireCouple } = require('../middleware/couple.middleware');
const { validateRequest } = require('../middleware/validate.middleware');
const dailyQaCtrl = require('../controllers/dailyQa.controller');

router.use(verifyAuth, requireCouple);

// GET /api/couple/daily-qa – get today's question & dual unlock status
router.get('/', dailyQaCtrl.getTodayQa);

// GET /api/couple/daily-qa/history – get unlocked past Q&A archive
router.get(
    '/history',
    [query('limit').optional().isInt({ min: 1, max: 60 })],
    validateRequest,
    dailyQaCtrl.getQaHistory
);

// POST /api/couple/daily-qa/answer – submit current user's answer
router.post(
    '/answer',
    [
        body('answer')
            .isString()
            .trim()
            .notEmpty()
            .isLength({ max: 1000 })
            .withMessage('Câu trả lời không được để trống'),
    ],
    validateRequest,
    dailyQaCtrl.submitAnswer
);

module.exports = router;
