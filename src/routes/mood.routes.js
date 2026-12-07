const express = require('express');
const { body, param, query } = require('express-validator');
const moodCtrl = require('../controllers/mood.controller');
const { verifyAuth } = require('../middleware/auth.middleware');
const { requireCouple } = require('../middleware/couple.middleware');
const { validateRequest } = require('../middleware/validate.middleware');

const router = express.Router();

router.use(verifyAuth, requireCouple);

// GET /api/mood/current – get my & partner's current mood
router.get('/current', moodCtrl.getCurrent);

// GET /api/mood/history – get mood history (last 30 entries per person)
router.get(
    '/history',
    [
        query('page').optional().isInt({ min: 1 }),
        query('limit').optional().isInt({ min: 1, max: 100 }),
    ],
    validateRequest,
    moodCtrl.getHistory
);

// POST /api/mood – log a new mood (10 Gen Z couple moods + validated voice note!)
router.post(
    '/',
    [
        body('type').isIn(['happy', 'sad', 'miss', 'angry', 'love', 'pout', 'tired', 'hungry', 'sleepy', 'anxious']),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
        body('voice_note_base64').optional({ nullable: true }).isString().isLength({ max: 500000 }),
        body('voice_duration_seconds').optional({ nullable: true }).isInt({ min: 0, max: 15 }),
    ],
    validateRequest,
    moodCtrl.create
);

// POST /api/mood/:id/react – react/comfort partner's mood
router.post(
    '/:id/react',
    [
        param('id').isUUID(),
        body('emoji').isString().trim().isLength({ min: 1, max: 12 }),
    ],
    validateRequest,
    moodCtrl.reactToMood
);

// DELETE /api/mood/:id – delete own mood entry
router.delete('/:id', [param('id').isUUID()], validateRequest, moodCtrl.remove);

module.exports = router;
