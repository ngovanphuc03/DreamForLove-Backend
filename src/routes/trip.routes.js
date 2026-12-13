const express = require('express');
const { body, param, query } = require('express-validator');
const tripCtrl = require('../controllers/trip.controller');
const { verifyAuth } = require('../middleware/auth.middleware');
const { requireCouple } = require('../middleware/couple.middleware');
const { validateRequest } = require('../middleware/validate.middleware');

const router = express.Router();

router.use(verifyAuth, requireCouple);

router.get(
    '/',
    [
        query('page').optional().isInt({ min: 1 }),
        query('limit').optional().isInt({ min: 1, max: 50 }),
        query('is_done').optional().isIn(['true', 'false']),
    ],
    validateRequest,
    tripCtrl.list
);

router.post(
    '/',
    [
        body('title').notEmpty().isString().trim().isLength({ max: 120 }),
        body('location').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 1500 }),
        body('planned_date').optional({ nullable: true }).isISO8601(),
        body('planned_time').optional({ nullable: true }).isString().trim().isLength({ max: 16 }),
        body('trip_type').optional({ nullable: true }).isIn(['date', 'travel']),
    ],
    validateRequest,
    tripCtrl.create
);

router.patch(
    '/:id',
    [
        param('id').isUUID(),
        body('title').optional().isString().trim().isLength({ max: 120 }),
        body('location').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 1500 }),
        body('planned_date').optional({ nullable: true }).isISO8601(),
        body('planned_time').optional({ nullable: true }).isString().trim().isLength({ max: 16 }),
        body('trip_type').optional({ nullable: true }).isIn(['date', 'travel']),
        body('memory_note').optional({ nullable: true }).isString().trim().isLength({ max: 1500 }),
        body('rating').optional({ nullable: true }).isInt({ min: 1, max: 5 }),
        body('is_done').optional().isBoolean(),
    ],
    validateRequest,
    tripCtrl.update
);

router.patch(
    '/:id/done',
    [
        param('id').isUUID(),
        body('is_done').optional().isBoolean(),
    ],
    validateRequest,
    tripCtrl.markDone
);

router.patch(
    '/:id/packing',
    [
        param('id').isUUID(),
        body('packing_list').optional().isArray(),
        body('packing_items').optional().isArray(),
    ],
    validateRequest,
    tripCtrl.updatePackingList
);

router.post(
    '/:id/heading-out',
    [
        param('id').isUUID(),
        body('travel_mode').optional().isString().trim().isLength({ max: 40 }),
        body('emoji').optional().isString().trim().isLength({ max: 16 }),
    ],
    validateRequest,
    tripCtrl.headingOut
);

router.delete('/:id', [param('id').isUUID()], validateRequest, tripCtrl.remove);

module.exports = router;

