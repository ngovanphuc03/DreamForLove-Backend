const express = require('express');
const { body, param, query } = require('express-validator');
const foodCtrl = require('../controllers/food.controller');
const { verifyAuth } = require('../middleware/auth.middleware');
const { requireCouple } = require('../middleware/couple.middleware');
const { validateRequest } = require('../middleware/validate.middleware');

const router = express.Router();

router.use(verifyAuth, requireCouple);

// GET /api/food – list all food items with optional category & favorite filters
router.get(
    '/',
    [
        query('page').optional().isInt({ min: 1 }),
        query('limit').optional().isInt({ min: 1, max: 100 }),
        query('category').optional().isString().trim(),
        query('favorite').optional().isBoolean(),
    ],
    validateRequest,
    foodCtrl.list
);

// GET /api/food/history – list meal history
router.get(
    '/history',
    [
        query('page').optional().isInt({ min: 1 }),
        query('limit').optional().isInt({ min: 1, max: 50 }),
    ],
    validateRequest,
    foodCtrl.getHistory
);

// GET /api/food/spin – random food picker 🎰 with filter modes
router.get(
    '/spin',
    [
        query('mode').optional().isIn(['all', 'uneaten', 'favorite', 'category']),
        query('category').optional().isString().trim(),
    ],
    validateRequest,
    foodCtrl.spin
);

// POST /api/food – add single new food item
router.post(
    '/',
    [
        body('name').notEmpty().isString().trim().isLength({ max: 100 }),
        body('emoji').optional({ nullable: true }).isString().isLength({ max: 10 }),
        body('location').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
        body('category').optional({ nullable: true }).isString().trim().isLength({ max: 50 }),
        body('notes').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
        body('budget_tier').optional({ nullable: true }).isString().trim().isLength({ max: 16 }),
        body('craving_tags').optional({ nullable: true }).isArray(),
        body('is_favorite').optional().isBoolean(),
    ],
    validateRequest,
    foodCtrl.create
);

// GET / POST persistent couple meal proposal (survives offline & tab switches!)
router.get('/propose', foodCtrl.getPendingProposal);
router.post(
    '/propose',
    [
        body('foodName').notEmpty().isString().trim().isLength({ max: 120 }),
        body('emoji').optional({ nullable: true }).isString().isLength({ max: 12 }),
        body('category').optional({ nullable: true }).isString().isLength({ max: 60 }),
        body('location').optional({ nullable: true }).isString().isLength({ max: 255 }),
        body('foodId').optional({ nullable: true }).isString(),
    ],
    validateRequest,
    foodCtrl.proposeMeal
);
router.post(
    '/propose/respond',
    [body('accepted').isBoolean()],
    validateRequest,
    foodCtrl.respondProposal
);

// POST /api/food/pack – batch import mood food pack
router.post(
    '/pack',
    [
        body('items').isArray({ min: 1, max: 20 }),
        body('items.*.name').notEmpty().isString().trim().isLength({ max: 100 }),
        body('items.*.emoji').optional().isString().isLength({ max: 10 }),
        body('items.*.category').optional().isString().trim().isLength({ max: 50 }),
        body('items.*.location').optional().isString().trim().isLength({ max: 255 }),
        body('items.*.notes').optional().isString().trim().isLength({ max: 500 }),
        body('items.*.is_favorite').optional().isBoolean(),
    ],
    validateRequest,
    foodCtrl.importPack
);

// DELETE /api/food/:id – remove food item
router.delete('/:id', [param('id').isUUID()], validateRequest, foodCtrl.remove);

// PATCH /api/food/:id - update food item (nullable so users can clear location/notes!)
router.patch(
    '/:id',
    [
        param('id').isUUID(),
        body('name').optional().isString().trim().isLength({ max: 100 }),
        body('emoji').optional({ nullable: true }).isString().isLength({ max: 10 }),
        body('location').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
        body('category').optional({ nullable: true }).isString().trim().isLength({ max: 50 }),
        body('notes').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
        body('budget_tier').optional({ nullable: true }).isString().trim().isLength({ max: 16 }),
        body('craving_tags').optional({ nullable: true }).isArray(),
        body('is_favorite').optional().isBoolean(),
    ],
    validateRequest,
    foodCtrl.update
);

// POST /api/food/:id/eat – log a confirmed meal (ALWAYS increments eat_count + history!)
router.post(
    '/:id/eat',
    [
        param('id').isUUID(),
        body('rating').optional({ nullable: true }).isInt({ min: 1, max: 5 }),
        body('review_note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
    ],
    validateRequest,
    foodCtrl.recordMealEaten
);

// PATCH /api/food/:id/toggle-eaten - toggle eaten/crave again
router.patch('/:id/toggle-eaten', [param('id').isUUID()], validateRequest, foodCtrl.toggleEaten);

// PATCH /api/food/:id/toggle-favorite - toggle favorite star
router.patch('/:id/toggle-favorite', [param('id').isUUID()], validateRequest, foodCtrl.toggleFavorite);

// PATCH /api/food/:id/eaten - backward compatible
router.patch('/:id/eaten', [param('id').isUUID()], validateRequest, foodCtrl.markEaten);

module.exports = router;
