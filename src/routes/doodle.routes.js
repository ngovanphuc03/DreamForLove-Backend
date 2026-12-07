const express = require('express');
const { body, param, query: queryValidator } = require('express-validator');
const doodleCtrl = require('../controllers/doodle.controller');
const { verifyAuth } = require('../middleware/auth.middleware');
const { requireCouple } = require('../middleware/couple.middleware');
const { validateRequest } = require('../middleware/validate.middleware');

const router = express.Router();

router.use(verifyAuth);
router.use(requireCouple);

// GET /api/doodles/latest – Get the most recent doodle
router.get('/latest', doodleCtrl.getLatestDoodle);

// GET /api/doodles/history – Get paginated doodle history with optional filter
router.get(
    '/history',
    [
        queryValidator('page').optional().isInt({ min: 1 }),
        queryValidator('limit').optional().isInt({ min: 1, max: 50 }),
        queryValidator('filter').optional().isIn(['all', 'coop', 'secret', 'pinned']),
    ],
    validateRequest,
    doodleCtrl.getDoodleHistory
);

// POST /api/doodles/invite-live – Invite partner to join live co-draw canvas
router.post(
    '/invite-live',
    [
        body('paperStyle')
            .optional({ values: 'falsy' })
            .isIn(['caroGrid', 'parchment', 'blushSakura', 'darkNeon', 'loveDots']),
        body('paper_style')
            .optional({ values: 'falsy' })
            .isIn(['caroGrid', 'parchment', 'blushSakura', 'darkNeon', 'loveDots']),
        body('parentDoodleId').optional({ values: 'falsy' }).isUUID(),
        body('parent_doodle_id').optional({ values: 'falsy' }).isUUID(),
        body('gameMode').optional({ values: 'falsy' }).isString().isLength({ max: 32 }),
        body('game_mode').optional({ values: 'falsy' }).isString().isLength({ max: 32 }),
    ],
    validateRequest,
    doodleCtrl.inviteLiveDoodle
);

// GET /api/doodles/:id – Get single doodle with complete stroke points
router.get(
    '/:id',
    [param('id').isUUID()],
    validateRequest,
    doodleCtrl.getDoodleById
);

// POST /api/doodles – Create a new doodle or chain doodle
router.post(
    '/',
    [
        body('strokes_data').optional(),
        // Note: Do not cap image_base64 length here so createDoodle returns structured 413 IMAGE_TOO_LARGE
        body('image_base64').optional({ nullable: true }).isString(),
        body('is_chain').optional().isBoolean(),
        body('is_secret').optional().isBoolean(),
        body('parent_doodle_id').optional({ nullable: true }).isUUID(),
        body('paper_style')
            .optional({ nullable: true })
            .isIn(['caroGrid', 'parchment', 'blushSakura', 'darkNeon', 'loveDots']),
        body('game_mode').optional({ nullable: true }).isString().isLength({ max: 32 }),
        body('game_meta')
            .optional({ nullable: true })
            .custom((val) => val === null || (typeof val === 'object' && !Array.isArray(val))),
    ],
    validateRequest,
    doodleCtrl.createDoodle
);

// POST /api/doodles/:id/reveal – Mark a secret doodle as revealed and notify sender
router.post(
    '/:id/reveal',
    [param('id').isUUID()],
    validateRequest,
    doodleCtrl.revealSecretDoodle
);

// POST /api/doodles/:id/react – Add, update, or remove a couple emoji reaction
router.post(
    '/:id/react',
    [
        param('id').isUUID(),
        body('remove').optional().isBoolean(),
        body('emoji')
            .if((_value, { req }) => req.body?.remove !== true)
            .isString()
            .trim()
            .isLength({ min: 1, max: 12 }),
    ],
    validateRequest,
    doodleCtrl.reactToDoodle
);

// POST /api/doodles/:id/pin – Toggle pinned state for a doodle
router.post(
    '/:id/pin',
    [param('id').isUUID()],
    validateRequest,
    doodleCtrl.togglePinDoodle
);

// DELETE /api/doodles/:id – Delete a doodle in this couple room
router.delete(
    '/:id',
    [param('id').isUUID()],
    validateRequest,
    doodleCtrl.deleteDoodle
);

module.exports = router;
