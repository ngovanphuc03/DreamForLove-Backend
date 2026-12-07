const express = require('express');
const { body, param, query } = require('express-validator');
const wishCtrl = require('../controllers/wishlist.controller');
const { verifyAuth } = require('../middleware/auth.middleware');
const { requireCouple } = require('../middleware/couple.middleware');
const { validateRequest } = require('../middleware/validate.middleware');

const router = express.Router();

router.use(verifyAuth, requireCouple);

// GET  /api/wishlist – list all wish items (supports ?owner=mine|partner)
router.get(
    '/',
    [
        query('page').optional().isInt({ min: 1 }),
        query('limit').optional().isInt({ min: 1, max: 50 }),
        query('owner').optional().isIn(['all', 'mine', 'partner']),
    ],
    validateRequest,
    wishCtrl.list
);

// POST /api/wishlist – create new wish item
router.post(
    '/',
    [
        body('name').notEmpty().isString().trim().isLength({ max: 255 }),
        body('category').optional({ nullable: true }).isString().trim().isLength({ max: 100 }),
        body('price').optional({ nullable: true }).isFloat({ min: 0 }),
        body('priority').optional().isIn(['low', 'mid', 'high']),
        body('image_url').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 2000000 }),
        body('product_url').optional({ nullable: true, checkFalsy: true }).isURL(),
        body('occasion').optional({ nullable: true }).isString().trim().isLength({ max: 64 }),
        body('gift_note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
    ],
    validateRequest,
    wishCtrl.create
);

// PATCH /api/wishlist/:id/claim – 3-stage secret gift lifecycle ('open'|'secret_claimed'|'gifted')
router.patch(
    '/:id/claim',
    [
        param('id').isUUID(),
        body('claim_status').isIn(['open', 'secret_claimed', 'gifted']),
        body('thank_you_note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
    ],
    validateRequest,
    wishCtrl.updateClaimStatus
);

// PATCH /api/wishlist/:id/bought – mark as bought
router.patch(
    '/:id/bought',
    [
        param('id').isUUID(),
        body('is_bought').optional().isBoolean(),
    ],
    validateRequest,
    wishCtrl.markBought
);

// DELETE /api/wishlist/:id – soft delete
router.delete('/:id', [param('id').isUUID()], validateRequest, wishCtrl.remove);

// PATCH /api/wishlist/:id - update wish item (nullable URLs so edits without URLs never 400!)
router.patch(
    '/:id',
    [
        param('id').isUUID(),
        body('name').optional().isString().trim().isLength({ max: 255 }),
        body('category').optional({ nullable: true }).isString().trim().isLength({ max: 100 }),
        body('price').optional({ nullable: true }).isFloat({ min: 0 }),
        body('priority').optional().isIn(['low', 'mid', 'high']),
        body('image_url').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 2000000 }),
        body('product_url').optional({ nullable: true, checkFalsy: true }).isURL(),
        body('occasion').optional({ nullable: true }).isString().trim().isLength({ max: 64 }),
        body('gift_note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
    ],
    validateRequest,
    wishCtrl.update
);

module.exports = router;
