const express = require('express');
const { body, param, query } = require('express-validator');
const tripCtrl = require('../controllers/trip.controller');
const studioCtrl = require('../controllers/tripStudio.controller');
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
        body('title').notEmpty().isString().trim().isLength({ min: 1, max: 120 }),
        body('location').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 1500 }),
        body('planned_date').optional({ nullable: true }).isISO8601(),
        body('end_date').optional({ nullable: true }).isISO8601(),
        body('planned_time').optional({ nullable: true }).isString().trim().isLength({ max: 16 }),
        body('trip_type').optional({ nullable: true }).isIn(['date', 'travel']),
        body('travel_vibe').optional({ nullable: true }).isIn(['beach', 'mountain', 'city', 'staycation']),
        body('duration_days').optional({ nullable: true }).isInt({ min: 1, max: 30 }),
        body('budget_target').optional({ nullable: true }).isNumeric(),
        body('fund_enabled').optional().isBoolean(),
        body('fund_holder_user_id').optional({ nullable: true }).isUUID(),
        body('date_stops').optional({ nullable: true }).isArray(),
    ],
    validateRequest,
    tripCtrl.create
);

router.patch(
    '/:id',
    [
        param('id').isUUID(),
        body('title').optional().isString().trim().notEmpty().isLength({ max: 120 }),
        body('location').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 1500 }),
        body('planned_date').optional({ nullable: true }).isISO8601(),
        body('end_date').optional({ nullable: true }).isISO8601(),
        body('planned_time').optional({ nullable: true }).isString().trim().isLength({ max: 16 }),
        body('trip_type').optional({ nullable: true }).isIn(['date', 'travel']),
        body('travel_vibe').optional({ nullable: true }).isIn(['beach', 'mountain', 'city', 'staycation']),
        body('duration_days').optional({ nullable: true }).isInt({ min: 1, max: 30 }),
        body('budget_target').optional({ nullable: true }).isNumeric(),
        body('fund_enabled').optional().isBoolean(),
        body('fund_holder_user_id').optional({ nullable: true }).isUUID(),
        body('date_stops').optional({ nullable: true }).isArray(),
        body('memory_note').optional({ nullable: true }).isString().trim().isLength({ max: 1500 }),
        body('rating').optional({ nullable: true }).isInt({ min: 1, max: 5 }),
    ],
    validateRequest,
    tripCtrl.update
);

router.patch(
    '/:id/done',
    [
        param('id').isUUID(),
        body('is_done').optional().isBoolean(),
        body('memory_note').optional({ nullable: true }).isString().trim().isLength({ max: 1500 }),
        body('rating').optional({ nullable: true }).isInt({ min: 1, max: 5 }),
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
        body('eta_minutes').optional({ nullable: true }).isInt({ min: 1, max: 240 }),
    ],
    validateRequest,
    tripCtrl.headingOut
);

router.delete('/:id', [param('id').isUUID()], validateRequest, tripCtrl.remove);

// ── LOVE+ Travel Studio Routes ───────────────────────────────────────────
router.get('/:id/studio', [param('id').isUUID()], validateRequest, studioCtrl.getStudio);

router.patch(
    '/:id/budget',
    [
        param('id').isUUID(),
        body('end_date').optional({ nullable: true }).isISO8601(),
        body('duration_days').optional({ nullable: true }).isInt({ min: 1, max: 30 }),
        body('travel_vibe').optional({ nullable: true }).isIn(['beach', 'mountain', 'city', 'staycation']),
        body('budget_target').optional({ nullable: true }).isNumeric(),
        body('fund_enabled').optional().isBoolean(),
        body('shared_fund_a').optional({ nullable: true }).isNumeric(),
        body('shared_fund_b').optional({ nullable: true }).isNumeric(),
        body('fund_holder_user_id').optional({ nullable: true }).isUUID(),
        body('currency').optional({ nullable: true }).isIn(['VND', 'THB', 'JPY', 'KRW', 'SGD', 'TWD', 'USD']),
        body('exchange_rate').optional({ nullable: true }).isNumeric(),
        body('default_split_ratio_a').optional({ nullable: true }).isInt({ min: 0, max: 100 }),
        body('cover_image_base64').optional({ nullable: true }).isString(),
    ],
    validateRequest,
    studioCtrl.updateBudget
);

router.post(
    '/:id/itinerary',
    [
        param('id').isUUID(),
        body('title').notEmpty().isString().trim().isLength({ min: 1, max: 160 }),
        body('day_index').optional().isInt({ min: 0, max: 30 }),
        body('start_time').optional({ nullable: true }).isString().trim().isLength({ max: 8 }),
        body('end_time').optional({ nullable: true }).isString().trim().isLength({ max: 8 }),
        body('category').optional({ nullable: true }).isIn(['food', 'cafe', 'sightseeing', 'hotel', 'transport', 'photo', 'other']),
        body('location_name').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
        body('estimated_cost').optional({ nullable: true }).isNumeric(),
        body('is_secret').optional().isBoolean(),
        body('secret_hint').optional({ nullable: true }).isString().trim().isLength({ max: 160 }),
    ],
    validateRequest,
    studioCtrl.createItineraryItem
);

router.patch(
    '/:id/itinerary/reorder',
    [
        param('id').isUUID(),
        body('items').isArray(),
    ],
    validateRequest,
    studioCtrl.reorderItineraryItems
);

router.patch(
    '/:id/itinerary/:itemId/reveal',
    [param('id').isUUID(), param('itemId').isUUID()],
    validateRequest,
    studioCtrl.revealItineraryItem
);

router.patch(
    '/:id/itinerary/:itemId',
    [
        param('id').isUUID(),
        param('itemId').isUUID(),
        body('day_index').optional().isInt({ min: 0, max: 30 }),
        body('sort_order').optional().isInt({ min: 0, max: 500 }),
        body('start_time').optional({ nullable: true }).isString().trim().isLength({ max: 8 }),
        body('end_time').optional({ nullable: true }).isString().trim().isLength({ max: 8 }),
        body('category').optional({ nullable: true }).isIn(['food', 'cafe', 'sightseeing', 'hotel', 'transport', 'photo', 'other']),
        body('title').optional().isString().trim().notEmpty().isLength({ max: 160 }),
        body('location_name').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
        body('estimated_cost').optional({ nullable: true }).isNumeric(),
        body('status').optional().isIn(['planned', 'checked_in', 'skipped']),
        body('is_secret').optional().isBoolean(),
        body('secret_hint').optional({ nullable: true }).isString().trim().isLength({ max: 160 }),
    ],
    validateRequest,
    studioCtrl.updateItineraryItem
);

router.delete(
    '/:id/itinerary/:itemId',
    [param('id').isUUID(), param('itemId').isUUID()],
    validateRequest,
    studioCtrl.deleteItineraryItem
);

router.post(
    '/:id/expenses',
    [
        param('id').isUUID(),
        body('title').notEmpty().isString().trim().isLength({ min: 1, max: 160 }),
        body('amount').isNumeric(),
        body('original_amount').optional({ nullable: true }).isNumeric(),
        body('currency').optional({ nullable: true }).isIn(['VND', 'THB', 'JPY', 'KRW', 'SGD', 'TWD', 'USD']),
        body('exchange_rate').optional({ nullable: true }).isNumeric(),
        body('category').optional({ nullable: true }).isIn(['hotel', 'food', 'transport', 'activity', 'shopping', 'other']),
        body('split_mode').optional({ nullable: true }).isIn(['shared_fund', 'equal', 'custom_ratio', 'treat', 'reimburse', 'settlement']),
        body('user_a_share_pct').optional({ nullable: true }).isInt({ min: 0, max: 100 }),
        body('paid_by_user_id').optional({ nullable: true }).isUUID(),
        body('itinerary_item_id').optional({ nullable: true }).isUUID(),
        body('booking_id').optional({ nullable: true }).isUUID(),
        body('expense_date').optional({ nullable: true }).isISO8601(),
        body('day_index').optional({ nullable: true }).isInt({ min: 0, max: 30 }),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 600 }),
        body('receipt_image_base64').optional({ nullable: true }).isString(),
    ],
    validateRequest,
    studioCtrl.createExpense
);

router.patch(
    '/:id/expenses/:expenseId',
    [
        param('id').isUUID(),
        param('expenseId').isUUID(),
        body('title').optional().isString().trim().notEmpty().isLength({ max: 160 }),
        body('amount').optional().isNumeric(),
        body('original_amount').optional({ nullable: true }).isNumeric(),
        body('currency').optional({ nullable: true }).isIn(['VND', 'THB', 'JPY', 'KRW', 'SGD', 'TWD', 'USD']),
        body('exchange_rate').optional({ nullable: true }).isNumeric(),
        body('category').optional({ nullable: true }).isIn(['hotel', 'food', 'transport', 'activity', 'shopping', 'other']),
        body('split_mode').optional({ nullable: true }).isIn(['shared_fund', 'equal', 'custom_ratio', 'treat', 'reimburse', 'settlement']),
        body('user_a_share_pct').optional({ nullable: true }).isInt({ min: 0, max: 100 }),
        body('paid_by_user_id').optional({ nullable: true }).isUUID(),
        body('expense_date').optional({ nullable: true }).isISO8601(),
        body('day_index').optional({ nullable: true }).isInt({ min: 0, max: 30 }),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 600 }),
        body('receipt_image_base64').optional({ nullable: true }).isString(),
    ],
    validateRequest,
    studioCtrl.updateExpense
);

router.delete(
    '/:id/expenses/:expenseId',
    [param('id').isUUID(), param('expenseId').isUUID()],
    validateRequest,
    studioCtrl.deleteExpense
);

router.post(
    '/:id/expenses/:expenseId/react',
    [
        param('id').isUUID(),
        param('expenseId').isUUID(),
        body('emoji').notEmpty().isString().trim().isLength({ max: 12 }),
    ],
    validateRequest,
    studioCtrl.reactExpense
);

// ── Booking Vault Routes ─────────────────────────────────────────────────
router.post(
    '/:id/bookings',
    [
        param('id').isUUID(),
        body('title').notEmpty().isString().trim().isLength({ min: 1, max: 160 }),
        body('booking_type').optional({ nullable: true }).isIn(['flight', 'transport', 'hotel', 'ticket', 'rental', 'other']),
        body('provider_name').optional({ nullable: true }).isString().trim().isLength({ max: 120 }),
        body('confirmation_code').optional({ nullable: true }).isString().trim().isLength({ max: 64 }),
        body('start_datetime').optional({ nullable: true }).isISO8601(),
        body('end_datetime').optional({ nullable: true }).isISO8601(),
        body('start_local_text').optional({ nullable: true }).isString().trim().isLength({ max: 32 }),
        body('end_local_text').optional({ nullable: true }).isString().trim().isLength({ max: 32 }),
        body('address').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
        body('contact_phone').optional({ nullable: true }).isString().trim().isLength({ max: 40 }),
        body('total_amount').optional({ nullable: true }).isNumeric(),
        body('payment_status').optional({ nullable: true }).isIn(['booked', 'deposit', 'paid']),
        body('ticket_image_base64').optional({ nullable: true }).isString(),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
    ],
    validateRequest,
    studioCtrl.createBooking
);

router.patch(
    '/:id/bookings/:bookingId',
    [
        param('id').isUUID(),
        param('bookingId').isUUID(),
        body('title').optional().isString().trim().notEmpty().isLength({ max: 160 }),
        body('booking_type').optional({ nullable: true }).isIn(['flight', 'transport', 'hotel', 'ticket', 'rental', 'other']),
        body('provider_name').optional({ nullable: true }).isString().trim().isLength({ max: 120 }),
        body('confirmation_code').optional({ nullable: true }).isString().trim().isLength({ max: 64 }),
        body('start_datetime').optional({ nullable: true }).isISO8601(),
        body('end_datetime').optional({ nullable: true }).isISO8601(),
        body('start_local_text').optional({ nullable: true }).isString().trim().isLength({ max: 32 }),
        body('end_local_text').optional({ nullable: true }).isString().trim().isLength({ max: 32 }),
        body('address').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
        body('contact_phone').optional({ nullable: true }).isString().trim().isLength({ max: 40 }),
        body('total_amount').optional({ nullable: true }).isNumeric(),
        body('payment_status').optional({ nullable: true }).isIn(['booked', 'deposit', 'paid']),
        body('ticket_image_base64').optional({ nullable: true }).isString(),
        body('note').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
    ],
    validateRequest,
    studioCtrl.updateBooking
);

router.delete(
    '/:id/bookings/:bookingId',
    [param('id').isUUID(), param('bookingId').isUUID()],
    validateRequest,
    studioCtrl.deleteBooking
);

module.exports = router;
