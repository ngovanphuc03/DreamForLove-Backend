const { query, transaction } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const { getIO, isUserOnline } = require('../socket/socket.handler');
const { sendPushNotification } = require('../config/firebase');
const { getPartner } = require('../services/partner.service');
const logger = require('../config/logger');

const VALID_VIBES = new Set(['beach', 'mountain', 'city', 'staycation']);
const VALID_ITINERARY_CATEGORIES = new Set([
    'food', 'cafe', 'sightseeing', 'hotel', 'transport', 'photo', 'other',
]);
const VALID_ITINERARY_STATUSES = new Set(['planned', 'checked_in', 'skipped']);
const VALID_EXPENSE_CATEGORIES = new Set([
    'hotel', 'food', 'transport', 'activity', 'shopping', 'other',
]);
const VALID_SPLIT_MODES = new Set([
    'shared_fund', 'equal', 'custom_ratio', 'treat', 'reimburse', 'settlement',
]);
const VALID_CURRENCIES = new Set(['VND', 'THB', 'JPY', 'KRW', 'SGD', 'TWD', 'USD']);
const VALID_BOOKING_TYPES = new Set([
    'flight', 'transport', 'hotel', 'ticket', 'rental', 'other',
]);
const VALID_PAYMENT_STATUSES = new Set(['booked', 'deposit', 'paid']);
const VALID_REACTIONS = new Set(['❤️', '🥹', '🫶', '🙏', '✨']);
const MAX_IMAGE_BASE64_LENGTH = 2_600_000;
const VALID_IMAGE_DATA_URI = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i;

const TRIP_STUDIO_SELECT = `
    tp.id, tp.couple_room_id, tp.added_by, tp.title, tp.location, tp.note,
    tp.planned_date::text AS planned_date,
    tp.end_date::text AS end_date,
    tp.planned_time, tp.trip_type, tp.travel_vibe, tp.duration_days,
    tp.budget_target, tp.fund_enabled, tp.shared_fund_a, tp.shared_fund_b,
    tp.fund_holder_user_id, tp.currency, tp.exchange_rate, tp.default_split_ratio_a,
    tp.cover_image_base64, tp.memory_note, tp.rating, tp.is_done, tp.is_deleted,
    tp.packing_list, tp.packing_items, tp.date_stops,
    (tp.cover_image_base64 IS NOT NULL AND length(tp.cover_image_base64) > 0) AS has_cover_image,
    tp.created_at, tp.updated_at
`;

function sanitizeBase64Image(raw) {
    if (raw === null || raw === '') return null;
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.length > MAX_IMAGE_BASE64_LENGTH) {
        return '__TOO_LARGE__';
    }
    if (!VALID_IMAGE_DATA_URI.test(trimmed)) {
        return '__INVALID_IMAGE__';
    }
    return trimmed;
}

function extractDateOnly(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const m = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : trimmed;
}

function parseNonNegBigInt(val, max = 500_000_000_000) {
    if (val === null || val === undefined || val === '') return null;
    const num = Math.round(Number(val));
    if (!Number.isFinite(num) || num < 0) return 0;
    return Math.min(num, max);
}

function parsePositiveNumber(val, fallback = 1) {
    if (val === null || val === undefined || val === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.min(n, 10_000_000);
}

function parseRatioPct(val, fallback = 50) {
    if (val === null || val === undefined || val === '') return fallback;
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(100, n));
}

function parseDayIndex(raw, fallback = 1) {
    if (raw === null || raw === undefined || raw === '') return fallback;
    const parsed = parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(0, Math.min(30, parsed));
}

function sanitizeItineraryForViewer(item, viewerUserId) {
    if (!item) return item;
    const isHiddenSecret =
        item.is_secret === true &&
        item.secret_revealed !== true &&
        item.added_by !== viewerUserId;
    if (!isHiddenSecret) return item;
    return {
        ...item,
        title: 'Bí mật của người thương 🎁',
        location_name: '',
        note: null,
        estimated_cost: null,
    };
}

function maskItineraryForPartnerBroadcast(item) {
    if (!item) return item;
    if (item.is_secret === true && item.secret_revealed !== true) {
        return {
            ...item,
            title: 'Bí mật của người thương 🎁',
            location_name: '',
            note: null,
            estimated_cost: null,
        };
    }
    return item;
}

function sanitizeExpenseForViewer(expense, hiddenSecretItemIds) {
    if (!expense || !expense.itinerary_item_id) return expense;
    if (hiddenSecretItemIds.has(expense.itinerary_item_id)) {
        return {
            ...expense,
            title: 'Khoản chi bí mật 🎁',
            note: null,
            receipt_image_base64: null,
        };
    }
    return expense;
}

function emitStudioSync(roomId, userId, payload) {
    const io = getIO();
    if (!io) return;
    io.to(`room:${roomId}`).except(`user:${userId}`).emit('trip:studio_sync', payload);
}

async function ensureTripBelongsToRoom(tripId, roomId) {
    const res = await query(
        `SELECT ${TRIP_STUDIO_SELECT}, u.display_name AS added_by_name
         FROM trip_plans tp
         JOIN users u ON tp.added_by = u.id
         WHERE tp.id = $1 AND tp.couple_room_id = $2 AND tp.is_deleted = FALSE`,
        [tripId, roomId]
    );
    return res.rows[0] || null;
}

// GET /api/trips/:id/studio
async function getStudio(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const room = req.coupleRoom;
        const userId = req.dbUser.id;

        const trip = await ensureTripBelongsToRoom(tripId, room.id);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const [membersRes, itineraryRes, expensesRes, bookingsRes] = await Promise.all([
            query(
                `SELECT id, display_name, photo_url
                 FROM users
                 WHERE id = ANY($1::uuid[])`,
                [[room.user_a_id, room.user_b_id].filter(Boolean)]
            ),
            query(
                `SELECT ti.*, u.display_name AS added_by_name
                 FROM trip_itinerary_items ti
                 JOIN users u ON ti.added_by = u.id
                 WHERE ti.trip_id = $1 AND ti.couple_room_id = $2 AND ti.is_deleted = FALSE
                 ORDER BY ti.day_index ASC, ti.sort_order ASC, ti.created_at ASC`,
                [tripId, room.id]
            ),
            query(
                `SELECT te.id, te.trip_id, te.couple_room_id, te.added_by,
                        te.paid_by_user_id, te.itinerary_item_id, te.booking_id,
                        te.title, te.category, te.amount, te.original_amount,
                        te.currency, te.exchange_rate, te.split_mode, te.user_a_share_pct,
                        te.expense_date::text AS expense_date,
                        te.day_index, te.note, te.receipt_image_base64, te.reactions,
                        te.created_at, te.updated_at,
                        u.display_name AS added_by_name,
                        p.display_name AS paid_by_name
                 FROM trip_expenses te
                 JOIN users u ON te.added_by = u.id
                 LEFT JOIN users p ON te.paid_by_user_id = p.id
                 WHERE te.trip_id = $1 AND te.couple_room_id = $2 AND te.is_deleted = FALSE
                 ORDER BY COALESCE(te.expense_date, te.created_at::date) DESC, te.created_at DESC`,
                [tripId, room.id]
            ),
            query(
                `SELECT tb.*, u.display_name AS added_by_name
                 FROM trip_bookings tb
                 JOIN users u ON tb.added_by = u.id
                 WHERE tb.trip_id = $1 AND tb.couple_room_id = $2 AND tb.is_deleted = FALSE
                 ORDER BY tb.start_datetime ASC NULLS LAST, tb.created_at DESC`,
                [tripId, room.id]
            ),
        ]);

        const membersMap = new Map(membersRes.rows.map((m) => [m.id, m]));
        const userA = membersMap.get(room.user_a_id) || null;
        const userB = membersMap.get(room.user_b_id) || null;

        const hiddenSecretIds = new Set();
        const itineraryItems = itineraryRes.rows.map((item) => {
            if (item.is_secret === true && item.secret_revealed !== true && item.added_by !== userId) {
                hiddenSecretIds.add(item.id);
            }
            return sanitizeItineraryForViewer(item, userId);
        });

        const expenses = expensesRes.rows.map((e) =>
            sanitizeExpenseForViewer(e, hiddenSecretIds)
        );

        res.json({
            trip,
            room_members: {
                user_a_id: room.user_a_id,
                user_b_id: room.user_b_id,
                user_a_name: userA?.display_name || 'Người A',
                user_b_name: userB?.display_name || 'Người B',
                user_a_avatar: userA?.photo_url || null,
                user_b_avatar: userB?.photo_url || null,
            },
            itinerary_items: itineraryItems,
            expenses,
            bookings: bookingsRes.rows,
        });
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/budget
async function updateBudget(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const room = req.coupleRoom;
        const roomId = room.id;
        const userId = req.dbUser.id;
        const body = req.body || {};

        const existingTrip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!existingTrip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const hasEndDate = Object.prototype.hasOwnProperty.call(body, 'end_date');
        const endDateStr = hasEndDate ? extractDateOnly(body.end_date) : null;
        const plannedStr = extractDateOnly(existingTrip.planned_date);
        if (hasEndDate && endDateStr && plannedStr && endDateStr < plannedStr) {
            return res.status(400).json({ error: 'Ngày về không được trước ngày khởi hành' });
        }

        const hasDuration = Object.prototype.hasOwnProperty.call(body, 'duration_days') &&
            body.duration_days !== null && body.duration_days !== '';
        const hasVibe = Object.prototype.hasOwnProperty.call(body, 'travel_vibe') &&
            VALID_VIBES.has(body.travel_vibe);
        const hasBudget = Object.prototype.hasOwnProperty.call(body, 'budget_target');
        const hasFundEnabled = Object.prototype.hasOwnProperty.call(body, 'fund_enabled') &&
            typeof body.fund_enabled === 'boolean';
        const hasFundA = Object.prototype.hasOwnProperty.call(body, 'shared_fund_a');
        const hasFundB = Object.prototype.hasOwnProperty.call(body, 'shared_fund_b');
        const hasFundHolder = Object.prototype.hasOwnProperty.call(body, 'fund_holder_user_id');
        const hasCurrency = Object.prototype.hasOwnProperty.call(body, 'currency') &&
            VALID_CURRENCIES.has(String(body.currency || '').toUpperCase());
        const hasExchangeRate = Object.prototype.hasOwnProperty.call(body, 'exchange_rate') &&
            body.exchange_rate !== null && body.exchange_rate !== '';
        const hasSplitRatio = Object.prototype.hasOwnProperty.call(body, 'default_split_ratio_a') &&
            body.default_split_ratio_a !== null && body.default_split_ratio_a !== '';
        const hasCover = Object.prototype.hasOwnProperty.call(body, 'cover_image_base64');

        const coverImg = hasCover ? sanitizeBase64Image(body.cover_image_base64) : undefined;
        if (coverImg === '__TOO_LARGE__') {
            return res.status(413).json({ error: 'Ảnh bìa quá lớn (tối đa 2MB)' });
        }
        if (coverImg === '__INVALID_IMAGE__') {
            return res.status(400).json({ error: 'Định dạng ảnh bìa không hợp lệ' });
        }

        const durationVal = hasDuration
            ? Math.max(1, Math.min(30, parseInt(body.duration_days, 10) || 2))
            : null;
        const budgetVal = hasBudget
            ? (body.budget_target === null || body.budget_target === '' ? null : parseNonNegBigInt(body.budget_target))
            : null;
        const fundAVal = hasFundA ? (parseNonNegBigInt(body.shared_fund_a) ?? 0) : null;
        const fundBVal = hasFundB ? (parseNonNegBigInt(body.shared_fund_b) ?? 0) : null;
        const fundHolderVal = hasFundHolder
            ? (body.fund_holder_user_id &&
                (body.fund_holder_user_id === room.user_a_id || body.fund_holder_user_id === room.user_b_id)
                ? body.fund_holder_user_id
                : null)
            : null;
        const currencyVal = hasCurrency ? String(body.currency).toUpperCase() : null;
        const exchangeRateVal = hasExchangeRate
            ? parsePositiveNumber(body.exchange_rate, 1)
            : (currencyVal === 'VND' ? 1 : null);
        const splitRatioVal = hasSplitRatio ? parseRatioPct(body.default_split_ratio_a, 50) : null;

        const result = await query(
            `UPDATE trip_plans tp
             SET end_date              = CASE WHEN $3 THEN $4::date ELSE tp.end_date END,
                 duration_days         = CASE WHEN $5 THEN $6::smallint ELSE tp.duration_days END,
                 travel_vibe           = CASE WHEN $7 THEN $8 ELSE tp.travel_vibe END,
                 budget_target         = CASE WHEN $9 THEN $10::bigint ELSE tp.budget_target END,
                 fund_enabled          = CASE WHEN $11 THEN $12::boolean ELSE tp.fund_enabled END,
                 shared_fund_a         = CASE WHEN $13 THEN $14::bigint ELSE tp.shared_fund_a END,
                 shared_fund_b         = CASE WHEN $15 THEN $16::bigint ELSE tp.shared_fund_b END,
                 fund_holder_user_id   = CASE WHEN $17 THEN $18::uuid ELSE tp.fund_holder_user_id END,
                 currency              = CASE WHEN $19 THEN $20 ELSE tp.currency END,
                 exchange_rate         = CASE WHEN $21 THEN $22::numeric ELSE tp.exchange_rate END,
                 default_split_ratio_a = CASE WHEN $23 THEN $24::smallint ELSE tp.default_split_ratio_a END,
                 cover_image_base64    = CASE WHEN $25 THEN $26 ELSE tp.cover_image_base64 END,
                 updated_at            = NOW()
             FROM users u
             WHERE tp.id = $1 AND tp.couple_room_id = $2 AND tp.is_deleted = FALSE AND u.id = tp.added_by
             RETURNING ${TRIP_STUDIO_SELECT}, u.display_name AS added_by_name`,
            [
                tripId,
                roomId,
                hasEndDate, endDateStr,
                hasDuration, durationVal,
                hasVibe, hasVibe ? body.travel_vibe : null,
                hasBudget, budgetVal,
                hasFundEnabled, hasFundEnabled ? body.fund_enabled : null,
                hasFundA, fundAVal,
                hasFundB, fundBVal,
                hasFundHolder, fundHolderVal,
                hasCurrency, currencyVal,
                hasExchangeRate || (hasCurrency && currencyVal === 'VND'), exchangeRateVal ?? 1,
                hasSplitRatio, splitRatioVal,
                hasCover && coverImg !== undefined, coverImg ?? null,
            ]
        );

        const updatedTrip = result.rows[0];
        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'budget',
            action: 'update',
            trip: updatedTrip,
        });

        res.json(updatedTrip);
    } catch (err) {
        next(err);
    }
}

// POST /api/trips/:id/itinerary
async function createItineraryItem(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const senderName = req.dbUser.display_name || 'Người thương';

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const body = req.body || {};
        const dayIndex = parseDayIndex(body.day_index, 1);
        const category = VALID_ITINERARY_CATEGORIES.has(body.category)
            ? body.category
            : 'sightseeing';
        const isSecret = Boolean(body.is_secret);
        const estimatedCost = parseNonNegBigInt(body.estimated_cost);

        const maxOrderRes = await query(
            `SELECT COALESCE(MAX(sort_order), -1)::int AS max_order
             FROM trip_itinerary_items
             WHERE trip_id = $1 AND day_index = $2 AND is_deleted = FALSE`,
            [tripId, dayIndex]
        );
        const nextOrder = (maxOrderRes.rows[0]?.max_order ?? -1) + 1;

        const insertRes = await query(
            `INSERT INTO trip_itinerary_items (
                id, trip_id, couple_room_id, added_by, day_index, sort_order,
                start_time, end_time, category, title, location_name, note,
                estimated_cost, status, is_secret, secret_hint, secret_revealed
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'planned', $14, $15, FALSE)
             RETURNING *`,
            [
                uuidv4(),
                tripId,
                roomId,
                userId,
                dayIndex,
                nextOrder,
                body.start_time ? String(body.start_time).trim().slice(0, 8) : null,
                body.end_time ? String(body.end_time).trim().slice(0, 8) : null,
                category,
                String(body.title || '').trim().slice(0, 160),
                typeof body.location_name === 'string' ? body.location_name.trim().slice(0, 255) : '',
                body.note ? String(body.note).trim().slice(0, 1000) : null,
                estimatedCost,
                isSecret,
                isSecret && body.secret_hint ? String(body.secret_hint).trim().slice(0, 160) : null,
            ]
        );

        const item = { ...insertRes.rows[0], added_by_name: senderName };
        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'itinerary',
            action: 'create',
            item: maskItineraryForPartnerBroadcast(item),
        });

        res.status(201).json(item);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/itinerary/:itemId
async function updateItineraryItem(req, res, next) {
    try {
        const { id: tripId, itemId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const body = req.body || {};

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const existingRes = await query(
            `SELECT * FROM trip_itinerary_items
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
            [itemId, tripId, roomId]
        );
        if (!existingRes.rows.length) {
            return res.status(404).json({ error: 'Itinerary item not found' });
        }
        const existing = existingRes.rows[0];
        if (existing.is_secret && !existing.secret_revealed && existing.added_by !== userId) {
            return res.status(403).json({ error: 'Khung giờ bí mật chỉ người tạo mới chỉnh sửa được' });
        }

        const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title');
        const trimmedTitle = hasTitle ? String(body.title ?? '').trim().slice(0, 160) : null;
        if (hasTitle && !trimmedTitle) {
            return res.status(400).json({ error: 'Tên điểm dừng không được để trống' });
        }

        const hasDay = Object.prototype.hasOwnProperty.call(body, 'day_index');
        const hasSort = Object.prototype.hasOwnProperty.call(body, 'sort_order');
        const hasTime = Object.prototype.hasOwnProperty.call(body, 'start_time');
        const hasEndTime = Object.prototype.hasOwnProperty.call(body, 'end_time');
        const hasCat = Object.prototype.hasOwnProperty.call(body, 'category') &&
            VALID_ITINERARY_CATEGORIES.has(body.category);
        const hasLoc = Object.prototype.hasOwnProperty.call(body, 'location_name');
        const hasNote = Object.prototype.hasOwnProperty.call(body, 'note');
        const hasCost = Object.prototype.hasOwnProperty.call(body, 'estimated_cost');
        const hasStatus = Object.prototype.hasOwnProperty.call(body, 'status') &&
            VALID_ITINERARY_STATUSES.has(body.status);
        const hasSecret = Object.prototype.hasOwnProperty.call(body, 'is_secret') &&
            typeof body.is_secret === 'boolean';
        const hasHint = Object.prototype.hasOwnProperty.call(body, 'secret_hint');

        const nextDay = hasDay ? parseDayIndex(body.day_index, existing.day_index) : null;
        const nextSort = hasSort ? Math.max(0, parseInt(body.sort_order, 10) || 0) : null;
        const nextCost = hasCost
            ? (body.estimated_cost === null || body.estimated_cost === '' ? null : parseNonNegBigInt(body.estimated_cost))
            : null;

        const updateRes = await query(
            `UPDATE trip_itinerary_items ti
             SET day_index      = CASE WHEN $4 THEN $5::smallint ELSE ti.day_index END,
                 sort_order     = CASE WHEN $6 THEN $7::int ELSE ti.sort_order END,
                 start_time     = CASE WHEN $8 THEN $9 ELSE ti.start_time END,
                 end_time       = CASE WHEN $10 THEN $11 ELSE ti.end_time END,
                 category       = CASE WHEN $12 THEN $13 ELSE ti.category END,
                 title          = CASE WHEN $14 THEN $15 ELSE ti.title END,
                 location_name  = CASE WHEN $16 THEN $17 ELSE ti.location_name END,
                 note           = CASE WHEN $18 THEN $19 ELSE ti.note END,
                 estimated_cost = CASE WHEN $20 THEN $21::bigint ELSE ti.estimated_cost END,
                 status         = CASE WHEN $22 THEN $23 ELSE ti.status END,
                 is_secret      = CASE WHEN $24 THEN $25::boolean ELSE ti.is_secret END,
                 secret_hint    = CASE WHEN $26 THEN $27 ELSE ti.secret_hint END,
                 updated_at     = NOW()
             FROM users u
             WHERE ti.id = $1 AND ti.trip_id = $2 AND ti.couple_room_id = $3 AND ti.is_deleted = FALSE
               AND u.id = ti.added_by
             RETURNING ti.*, u.display_name AS added_by_name`,
            [
                itemId, tripId, roomId,
                hasDay, nextDay,
                hasSort, nextSort,
                hasTime, hasTime ? (body.start_time ? String(body.start_time).trim().slice(0, 8) : null) : null,
                hasEndTime, hasEndTime ? (body.end_time ? String(body.end_time).trim().slice(0, 8) : null) : null,
                hasCat, hasCat ? body.category : null,
                hasTitle, trimmedTitle,
                hasLoc, hasLoc ? String(body.location_name ?? '').trim().slice(0, 255) : null,
                hasNote, hasNote ? (body.note ? String(body.note).trim().slice(0, 1000) : null) : null,
                hasCost, nextCost,
                hasStatus, hasStatus ? body.status : null,
                hasSecret, hasSecret ? body.is_secret : null,
                hasHint, hasHint ? (body.secret_hint ? String(body.secret_hint).trim().slice(0, 160) : null) : null,
            ]
        );

        const updated = updateRes.rows[0];
        // Mask ONLY when broadcasting away from the secret creator (never overwrite creator!)
        const broadcastItem = updated.added_by === userId
            ? maskItineraryForPartnerBroadcast(updated)
            : updated;
        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'itinerary',
            action: 'update',
            item: broadcastItem,
        });

        res.json(sanitizeItineraryForViewer(updated, userId));
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/itinerary/:itemId/reveal
async function revealItineraryItem(req, res, next) {
    try {
        const { id: tripId, itemId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const senderName = req.dbUser.display_name || 'Người thương';

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const existingRes = await query(
            `SELECT * FROM trip_itinerary_items
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
            [itemId, tripId, roomId]
        );
        if (!existingRes.rows.length) {
            return res.status(404).json({ error: 'Itinerary item not found' });
        }
        if (existingRes.rows[0].added_by !== userId) {
            return res.status(403).json({ error: 'Chỉ người tạo bí mật mới có thể hé lộ!' });
        }

        const updateRes = await query(
            `UPDATE trip_itinerary_items ti
             SET secret_revealed = TRUE, updated_at = NOW()
             FROM users u
             WHERE ti.id = $1 AND ti.trip_id = $2 AND ti.couple_room_id = $3 AND u.id = ti.added_by
             RETURNING ti.*, u.display_name AS added_by_name`,
            [itemId, tripId, roomId]
        );
        const revealed = updateRes.rows[0];

        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'itinerary',
            action: 'reveal',
            item: revealed,
            senderName,
        });

        try {
            const partner = await getPartner(userId, roomId);
            if (partner) {
                const io = getIO();
                if (io && isUserOnline(partner.id)) {
                    io.to(`user:${partner.id}`).emit('trip:secret_revealed', {
                        tripId,
                        tripTitle: trip.title,
                        senderName,
                        itemTitle: revealed.title,
                    });
                } else if (partner.fcm_token) {
                    await sendPushNotification({
                        token: partner.fcm_token,
                        title: `🎁 ${senderName} vừa hé lộ bí mật!`,
                        body: `Mở lịch trình xem ngay: "${revealed.title}" ✨`,
                        data: { type: 'TRIP_SECRET_REVEALED', tripId },
                    });
                }
            }
        } catch (pushErr) {
            logger.warn(`[TripStudio] reveal notify error: ${pushErr.message}`);
        }

        res.json(revealed);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/itinerary/reorder
async function reorderItineraryItems(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const items = Array.isArray(req.body?.items) ? req.body.items : [];

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const sanitizedItems = [];
        await transaction(async (client) => {
            for (const entry of items.slice(0, 100)) {
                if (!entry?.id) continue;
                const dayIdx = parseDayIndex(entry.day_index, 1);
                const order = Math.max(0, parseInt(entry.sort_order ?? 0, 10) || 0);
                sanitizedItems.push({ id: entry.id, day_index: dayIdx, sort_order: order });
                await client.query(
                    `UPDATE trip_itinerary_items
                     SET day_index = $4, sort_order = $5, updated_at = NOW()
                     WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
                    [entry.id, tripId, roomId, dayIdx, order]
                );
            }
        });

        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'itinerary',
            action: 'reorder',
            items: sanitizedItems,
        });

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// DELETE /api/trips/:id/itinerary/:itemId
async function deleteItineraryItem(req, res, next) {
    try {
        const { id: tripId, itemId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const resDel = await query(
            `UPDATE trip_itinerary_items
             SET is_deleted = TRUE, updated_at = NOW()
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE
             RETURNING id`,
            [itemId, tripId, roomId]
        );
        if (!resDel.rows.length) {
            return res.status(404).json({ error: 'Itinerary item not found' });
        }

        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'itinerary',
            action: 'delete',
            itemId,
        });

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// POST /api/trips/:id/expenses
async function createExpense(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const room = req.coupleRoom;
        const userId = req.dbUser.id;
        const body = req.body || {};

        const trip = await ensureTripBelongsToRoom(tripId, room.id);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const amount = parseNonNegBigInt(body.amount);
        if (!amount || amount <= 0) {
            return res.status(400).json({ error: 'Số tiền phải lớn hơn 0' });
        }

        let linkedIsHiddenSecret = false;
        let safeItineraryId = null;
        if (body.itinerary_item_id) {
            const itCheck = await query(
                `SELECT id, is_secret, secret_revealed, added_by
                 FROM trip_itinerary_items
                 WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
                [body.itinerary_item_id, tripId, room.id]
            );
            if (!itCheck.rows.length) {
                return res.status(400).json({ error: 'Điểm lịch trình liên kết không hợp lệ' });
            }
            safeItineraryId = itCheck.rows[0].id;
            linkedIsHiddenSecret =
                itCheck.rows[0].is_secret === true && itCheck.rows[0].secret_revealed !== true;
        }

        let safeBookingId = null;
        if (body.booking_id) {
            const bkCheck = await query(
                `SELECT id FROM trip_bookings
                 WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
                [body.booking_id, tripId, room.id]
            );
            if (!bkCheck.rows.length) {
                return res.status(400).json({ error: 'Mã đặt chỗ liên kết không hợp lệ' });
            }
            safeBookingId = bkCheck.rows[0].id;
        }

        const splitMode = VALID_SPLIT_MODES.has(body.split_mode) ? body.split_mode : 'equal';
        const category = VALID_EXPENSE_CATEGORIES.has(body.category) ? body.category : 'food';
        const currency = VALID_CURRENCIES.has(String(body.currency || 'VND').toUpperCase())
            ? String(body.currency || 'VND').toUpperCase()
            : 'VND';
        const exchangeRate = currency === 'VND' ? 1 : parsePositiveNumber(body.exchange_rate, 1);
        const rawOriginal = body.original_amount !== undefined && body.original_amount !== null && body.original_amount !== ''
            ? Number(body.original_amount)
            : null;
        const originalAmount = rawOriginal !== null && Number.isFinite(rawOriginal) && rawOriginal > 0
            ? rawOriginal
            : null;
        const userASharePct = parseRatioPct(body.user_a_share_pct, 50);
        const receiptImg = Object.prototype.hasOwnProperty.call(body, 'receipt_image_base64')
            ? sanitizeBase64Image(body.receipt_image_base64)
            : null;
        if (receiptImg === '__TOO_LARGE__') {
            return res.status(413).json({ error: 'Ảnh hóa đơn quá lớn (tối đa 2MB)' });
        }
        if (receiptImg === '__INVALID_IMAGE__') {
            return res.status(400).json({ error: 'Định dạng ảnh hóa đơn không hợp lệ' });
        }

        let paidBy = null;
        if (splitMode !== 'shared_fund') {
            const candidate = body.paid_by_user_id || userId;
            paidBy = (candidate === room.user_a_id || candidate === room.user_b_id) ? candidate : userId;
        }

        const dayIndex = body.day_index !== undefined && body.day_index !== null && body.day_index !== ''
            ? parseDayIndex(body.day_index, 1)
            : null;
        const expenseDateStr = extractDateOnly(body.expense_date);

        const insertRes = await query(
            `WITH inserted AS (
                INSERT INTO trip_expenses (
                    id, trip_id, couple_room_id, added_by, paid_by_user_id,
                    itinerary_item_id, booking_id, title, category, amount, original_amount,
                    currency, exchange_rate, split_mode, user_a_share_pct,
                    expense_date, day_index, note, receipt_image_base64
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::date, $17, $18, $19)
                RETURNING *
             )
             SELECT i.id, i.trip_id, i.couple_room_id, i.added_by,
                    i.paid_by_user_id, i.itinerary_item_id, i.booking_id,
                    i.title, i.category, i.amount, i.original_amount,
                    i.currency, i.exchange_rate, i.split_mode, i.user_a_share_pct,
                    i.expense_date::text AS expense_date,
                    i.day_index, i.note, i.receipt_image_base64, i.reactions,
                    i.created_at, i.updated_at,
                    u.display_name AS added_by_name,
                    p.display_name AS paid_by_name
             FROM inserted i
             JOIN users u ON i.added_by = u.id
             LEFT JOIN users p ON i.paid_by_user_id = p.id`,
            [
                uuidv4(),
                tripId,
                room.id,
                userId,
                paidBy,
                safeItineraryId,
                safeBookingId,
                String(body.title || '').trim().slice(0, 160),
                category,
                amount,
                originalAmount,
                currency,
                exchangeRate,
                splitMode,
                userASharePct,
                expenseDateStr,
                dayIndex,
                body.note ? String(body.note).trim().slice(0, 600) : null,
                receiptImg || null,
            ]
        );

        const expense = insertRes.rows[0];
        const broadcastExpense = linkedIsHiddenSecret
            ? { ...expense, title: 'Khoản chi bí mật 🎁', note: null, receipt_image_base64: null }
            : expense;

        emitStudioSync(room.id, userId, {
            tripId,
            scope: 'expense',
            action: 'create',
            expense: broadcastExpense,
        });

        res.status(201).json(expense);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/expenses/:expenseId
async function updateExpense(req, res, next) {
    try {
        const { id: tripId, expenseId } = req.params;
        const room = req.coupleRoom;
        const userId = req.dbUser.id;
        const body = req.body || {};

        const trip = await ensureTripBelongsToRoom(tripId, room.id);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const existingRes = await query(
            `SELECT *, expense_date::text AS expense_date_text
             FROM trip_expenses
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
            [expenseId, tripId, room.id]
        );
        if (!existingRes.rows.length) {
            return res.status(404).json({ error: 'Expense not found' });
        }
        const existing = existingRes.rows[0];

        const nextTitle = Object.prototype.hasOwnProperty.call(body, 'title')
            ? String(body.title || '').trim().slice(0, 160) || existing.title
            : existing.title;
        let nextAmount = existing.amount;
        if (Object.prototype.hasOwnProperty.call(body, 'amount')) {
            const parsedAmt = parseNonNegBigInt(body.amount);
            if (!parsedAmt || parsedAmt <= 0) {
                return res.status(400).json({ error: 'Số tiền phải lớn hơn 0' });
            }
            nextAmount = parsedAmt;
        }
        if (!nextAmount || nextAmount <= 0) {
            return res.status(400).json({ error: 'Số tiền phải lớn hơn 0' });
        }
        const nextCategory = Object.prototype.hasOwnProperty.call(body, 'category') && VALID_EXPENSE_CATEGORIES.has(body.category)
            ? body.category
            : existing.category;
        const nextSplitMode = Object.prototype.hasOwnProperty.call(body, 'split_mode') && VALID_SPLIT_MODES.has(body.split_mode)
            ? body.split_mode
            : existing.split_mode;
        const nextCurrency = Object.prototype.hasOwnProperty.call(body, 'currency') && VALID_CURRENCIES.has(String(body.currency || '').toUpperCase())
            ? String(body.currency).toUpperCase()
            : existing.currency;
        const nextRate = nextCurrency === 'VND'
            ? 1
            : (Object.prototype.hasOwnProperty.call(body, 'exchange_rate')
                ? parsePositiveNumber(body.exchange_rate, Number(existing.exchange_rate) || 1)
                : Number(existing.exchange_rate) || 1);

        let nextOriginal = existing.original_amount;
        if (Object.prototype.hasOwnProperty.call(body, 'original_amount')) {
            if (body.original_amount === null || body.original_amount === '') {
                nextOriginal = null;
            } else {
                const parsedOrig = Number(body.original_amount);
                if (!Number.isFinite(parsedOrig) || parsedOrig <= 0) {
                    return res.status(400).json({ error: 'Số tiền ngoại tệ phải lớn hơn 0' });
                }
                nextOriginal = parsedOrig;
            }
        }
        if (nextCurrency === 'VND') nextOriginal = null;

        const nextRatio = Object.prototype.hasOwnProperty.call(body, 'user_a_share_pct')
            ? parseRatioPct(body.user_a_share_pct, existing.user_a_share_pct ?? 50)
            : (existing.user_a_share_pct ?? 50);
        const nextDate = Object.prototype.hasOwnProperty.call(body, 'expense_date')
            ? extractDateOnly(body.expense_date)
            : existing.expense_date_text;
        const nextDayIndex = Object.prototype.hasOwnProperty.call(body, 'day_index')
            ? (body.day_index === null || body.day_index === '' ? null : parseDayIndex(body.day_index, 1))
            : existing.day_index;
        const nextNote = Object.prototype.hasOwnProperty.call(body, 'note')
            ? (body.note ? String(body.note).trim().slice(0, 600) : null)
            : existing.note;

        let nextPaidBy = existing.paid_by_user_id;
        if (nextSplitMode === 'shared_fund') {
            nextPaidBy = null;
        } else if (Object.prototype.hasOwnProperty.call(body, 'paid_by_user_id')) {
            const candidate = body.paid_by_user_id;
            nextPaidBy = (candidate === room.user_a_id || candidate === room.user_b_id) ? candidate : userId;
        } else if (!nextPaidBy) {
            nextPaidBy = userId;
        }

        const hasReceipt = Object.prototype.hasOwnProperty.call(body, 'receipt_image_base64');
        const nextReceipt = hasReceipt
            ? sanitizeBase64Image(body.receipt_image_base64)
            : existing.receipt_image_base64;
        if (nextReceipt === '__TOO_LARGE__') {
            return res.status(413).json({ error: 'Ảnh hóa đơn quá lớn (tối đa 2MB)' });
        }
        if (nextReceipt === '__INVALID_IMAGE__') {
            return res.status(400).json({ error: 'Định dạng ảnh hóa đơn không hợp lệ' });
        }

        const updateRes = await query(
            `WITH updated AS (
                UPDATE trip_expenses
                SET title                = $4,
                    amount               = $5,
                    category             = $6,
                    split_mode           = $7,
                    paid_by_user_id      = $8,
                    currency             = $9,
                    exchange_rate        = $10,
                    original_amount      = $11,
                    user_a_share_pct     = $12,
                    expense_date         = $13::date,
                    day_index            = $14,
                    note                 = $15,
                    receipt_image_base64 = $16,
                    updated_at           = NOW()
                WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE
                RETURNING *
             )
             SELECT up.id, up.trip_id, up.couple_room_id, up.added_by,
                    up.paid_by_user_id, up.itinerary_item_id, up.booking_id,
                    up.title, up.category, up.amount, up.original_amount,
                    up.currency, up.exchange_rate, up.split_mode, up.user_a_share_pct,
                    up.expense_date::text AS expense_date,
                    up.day_index, up.note, up.receipt_image_base64, up.reactions,
                    up.created_at, up.updated_at,
                    u.display_name AS added_by_name,
                    p.display_name AS paid_by_name
             FROM updated up
             JOIN users u ON up.added_by = u.id
             LEFT JOIN users p ON up.paid_by_user_id = p.id`,
            [
                expenseId, tripId, room.id,
                nextTitle, nextAmount, nextCategory, nextSplitMode, nextPaidBy,
                nextCurrency, nextRate, nextOriginal, nextRatio, nextDate, nextDayIndex,
                nextNote, nextReceipt ?? null,
            ]
        );

        const updatedExpense = updateRes.rows[0];
        emitStudioSync(room.id, userId, {
            tripId,
            scope: 'expense',
            action: 'update',
            expense: updatedExpense,
        });

        res.json(updatedExpense);
    } catch (err) {
        next(err);
    }
}

// DELETE /api/trips/:id/expenses/:expenseId
async function deleteExpense(req, res, next) {
    try {
        const { id: tripId, expenseId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const delRes = await query(
            `UPDATE trip_expenses
             SET is_deleted = TRUE, updated_at = NOW()
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE
             RETURNING id`,
            [expenseId, tripId, roomId]
        );
        if (!delRes.rows.length) {
            return res.status(404).json({ error: 'Expense not found' });
        }

        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'expense',
            action: 'delete',
            expenseId,
        });

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

// POST /api/trips/:id/expenses/:expenseId/react (Transactional FOR UPDATE)
async function reactExpense(req, res, next) {
    try {
        const { id: tripId, expenseId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const userName = req.dbUser.display_name || 'Người thương';
        const emoji = String(req.body?.emoji || '❤️').trim();

        if (!VALID_REACTIONS.has(emoji)) {
            return res.status(400).json({ error: 'Biểu cảm không hợp lệ' });
        }

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const updatedExpense = await transaction(async (client) => {
            const currentRes = await client.query(
                `SELECT id, reactions
                 FROM trip_expenses
                 WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE
                 FOR UPDATE`,
                [expenseId, tripId, roomId]
            );
            if (!currentRes.rows.length) return null;

            const existingList = Array.isArray(currentRes.rows[0].reactions)
                ? currentRes.rows[0].reactions
                : [];
            const prevMine = existingList.find((r) => r?.user_id === userId);
            const nextList = existingList.filter((r) => r?.user_id !== userId);
            if (!prevMine || prevMine.emoji !== emoji) {
                nextList.push({
                    user_id: userId,
                    user_name: userName,
                    emoji,
                    created_at: new Date().toISOString(),
                });
            }

            const updateRes = await client.query(
                `WITH updated AS (
                    UPDATE trip_expenses
                    SET reactions = $4::jsonb, updated_at = NOW()
                    WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE
                    RETURNING *
                 )
                 SELECT up.id, up.trip_id, up.couple_room_id, up.added_by,
                        up.paid_by_user_id, up.itinerary_item_id, up.booking_id,
                        up.title, up.category, up.amount, up.original_amount,
                        up.currency, up.exchange_rate, up.split_mode, up.user_a_share_pct,
                        up.expense_date::text AS expense_date,
                        up.day_index, up.note, up.receipt_image_base64, up.reactions,
                        up.created_at, up.updated_at,
                        u.display_name AS added_by_name,
                        p.display_name AS paid_by_name
                 FROM updated up
                 JOIN users u ON up.added_by = u.id
                 LEFT JOIN users p ON up.paid_by_user_id = p.id`,
                [expenseId, tripId, roomId, JSON.stringify(nextList)]
            );
            return updateRes.rows[0] || null;
        });

        if (!updatedExpense) {
            return res.status(404).json({ error: 'Expense not found' });
        }

        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'expense',
            action: 'update',
            expense: updatedExpense,
        });

        res.json(updatedExpense);
    } catch (err) {
        next(err);
    }
}

// POST /api/trips/:id/bookings
async function createBooking(req, res, next) {
    try {
        const { id: tripId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const senderName = req.dbUser.display_name || 'Người thương';
        const body = req.body || {};

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        if (body.start_datetime && body.end_datetime) {
            const s = new Date(body.start_datetime).getTime();
            const e = new Date(body.end_datetime).getTime();
            if (Number.isFinite(s) && Number.isFinite(e) && e < s) {
                return res.status(400).json({ error: 'Thời gian trả phòng/đến không được trước thời gian nhận phòng/khởi hành' });
            }
        }

        const ticketImg = Object.prototype.hasOwnProperty.call(body, 'ticket_image_base64')
            ? sanitizeBase64Image(body.ticket_image_base64)
            : null;
        if (ticketImg === '__TOO_LARGE__') {
            return res.status(413).json({ error: 'Ảnh vé/QR quá lớn (tối đa 2MB)' });
        }
        if (ticketImg === '__INVALID_IMAGE__') {
            return res.status(400).json({ error: 'Định dạng ảnh vé/QR không hợp lệ' });
        }

        const bookingType = VALID_BOOKING_TYPES.has(body.booking_type) ? body.booking_type : 'hotel';
        const paymentStatus = VALID_PAYMENT_STATUSES.has(body.payment_status) ? body.payment_status : 'booked';
        const totalAmount = parseNonNegBigInt(body.total_amount);

        const insertRes = await query(
            `INSERT INTO trip_bookings (
                id, trip_id, couple_room_id, added_by, booking_type,
                title, provider_name, confirmation_code,
                start_datetime, end_datetime, start_local_text, end_local_text,
                address, contact_phone, total_amount, payment_status,
                ticket_image_base64, note
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz, $11, $12, $13, $14, $15, $16, $17, $18)
             RETURNING *`,
            [
                uuidv4(),
                tripId,
                roomId,
                userId,
                bookingType,
                String(body.title || '').trim().slice(0, 160),
                body.provider_name ? String(body.provider_name).trim().slice(0, 120) : null,
                body.confirmation_code ? String(body.confirmation_code).trim().slice(0, 64) : null,
                body.start_datetime || null,
                body.end_datetime || null,
                body.start_local_text ? String(body.start_local_text).trim().slice(0, 32) : null,
                body.end_local_text ? String(body.end_local_text).trim().slice(0, 32) : null,
                body.address ? String(body.address).trim().slice(0, 255) : null,
                body.contact_phone ? String(body.contact_phone).trim().slice(0, 40) : null,
                totalAmount,
                paymentStatus,
                ticketImg || null,
                body.note ? String(body.note).trim().slice(0, 1000) : null,
            ]
        );

        const booking = { ...insertRes.rows[0], added_by_name: senderName };
        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'booking',
            action: 'create',
            booking,
        });

        res.status(201).json(booking);
    } catch (err) {
        next(err);
    }
}

// PATCH /api/trips/:id/bookings/:bookingId
async function updateBooking(req, res, next) {
    try {
        const { id: tripId, bookingId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;
        const body = req.body || {};

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const existingRes = await query(
            `SELECT * FROM trip_bookings
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE`,
            [bookingId, tripId, roomId]
        );
        if (!existingRes.rows.length) {
            return res.status(404).json({ error: 'Booking not found' });
        }
        const ex = existingRes.rows[0];

        const nextStart = Object.prototype.hasOwnProperty.call(body, 'start_datetime')
            ? (body.start_datetime || null)
            : ex.start_datetime;
        const nextEnd = Object.prototype.hasOwnProperty.call(body, 'end_datetime')
            ? (body.end_datetime || null)
            : ex.end_datetime;
        if (nextStart && nextEnd) {
            const s = new Date(nextStart).getTime();
            const e = new Date(nextEnd).getTime();
            if (Number.isFinite(s) && Number.isFinite(e) && e < s) {
                return res.status(400).json({ error: 'Thời gian trả phòng/đến không được trước thời gian nhận phòng/khởi hành' });
            }
        }

        const hasTicketImg = Object.prototype.hasOwnProperty.call(body, 'ticket_image_base64');
        const nextTicketImg = hasTicketImg
            ? sanitizeBase64Image(body.ticket_image_base64)
            : ex.ticket_image_base64;
        if (nextTicketImg === '__TOO_LARGE__') {
            return res.status(413).json({ error: 'Ảnh vé/QR quá lớn (tối đa 2MB)' });
        }
        if (nextTicketImg === '__INVALID_IMAGE__') {
            return res.status(400).json({ error: 'Định dạng ảnh vé/QR không hợp lệ' });
        }

        const nextType = Object.prototype.hasOwnProperty.call(body, 'booking_type') && VALID_BOOKING_TYPES.has(body.booking_type)
            ? body.booking_type
            : ex.booking_type;
        const nextStatus = Object.prototype.hasOwnProperty.call(body, 'payment_status') && VALID_PAYMENT_STATUSES.has(body.payment_status)
            ? body.payment_status
            : ex.payment_status;
        const nextTitle = Object.prototype.hasOwnProperty.call(body, 'title')
            ? String(body.title || '').trim().slice(0, 160) || ex.title
            : ex.title;
        const nextProvider = Object.prototype.hasOwnProperty.call(body, 'provider_name')
            ? (body.provider_name ? String(body.provider_name).trim().slice(0, 120) : null)
            : ex.provider_name;
        const nextCode = Object.prototype.hasOwnProperty.call(body, 'confirmation_code')
            ? (body.confirmation_code ? String(body.confirmation_code).trim().slice(0, 64) : null)
            : ex.confirmation_code;
        const nextStartLocal = Object.prototype.hasOwnProperty.call(body, 'start_local_text')
            ? (body.start_local_text ? String(body.start_local_text).trim().slice(0, 32) : null)
            : ex.start_local_text;
        const nextEndLocal = Object.prototype.hasOwnProperty.call(body, 'end_local_text')
            ? (body.end_local_text ? String(body.end_local_text).trim().slice(0, 32) : null)
            : ex.end_local_text;
        const nextAddress = Object.prototype.hasOwnProperty.call(body, 'address')
            ? (body.address ? String(body.address).trim().slice(0, 255) : null)
            : ex.address;
        const nextPhone = Object.prototype.hasOwnProperty.call(body, 'contact_phone')
            ? (body.contact_phone ? String(body.contact_phone).trim().slice(0, 40) : null)
            : ex.contact_phone;
        const nextAmount = Object.prototype.hasOwnProperty.call(body, 'total_amount')
            ? parseNonNegBigInt(body.total_amount)
            : ex.total_amount;
        const nextNote = Object.prototype.hasOwnProperty.call(body, 'note')
            ? (body.note ? String(body.note).trim().slice(0, 1000) : null)
            : ex.note;

        const updateRes = await query(
            `WITH updated AS (
                UPDATE trip_bookings
                SET booking_type        = $4,
                    title               = $5,
                    provider_name       = $6,
                    confirmation_code   = $7,
                    start_datetime      = $8::timestamptz,
                    end_datetime        = $9::timestamptz,
                    start_local_text    = $10,
                    end_local_text      = $11,
                    address             = $12,
                    contact_phone       = $13,
                    total_amount        = $14,
                    payment_status      = $15,
                    ticket_image_base64 = $16,
                    note                = $17,
                    updated_at          = NOW()
                WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE
                RETURNING *
             )
             SELECT up.*, u.display_name AS added_by_name
             FROM updated up
             JOIN users u ON up.added_by = u.id`,
            [
                bookingId, tripId, roomId,
                nextType, nextTitle, nextProvider, nextCode,
                nextStart, nextEnd, nextStartLocal, nextEndLocal,
                nextAddress, nextPhone, nextAmount, nextStatus,
                nextTicketImg ?? null, nextNote,
            ]
        );

        const booking = updateRes.rows[0];
        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'booking',
            action: 'update',
            booking,
        });

        res.json(booking);
    } catch (err) {
        next(err);
    }
}

// DELETE /api/trips/:id/bookings/:bookingId
async function deleteBooking(req, res, next) {
    try {
        const { id: tripId, bookingId } = req.params;
        const roomId = req.coupleRoom.id;
        const userId = req.dbUser.id;

        const trip = await ensureTripBelongsToRoom(tripId, roomId);
        if (!trip) {
            return res.status(404).json({ error: 'Trip plan not found' });
        }

        const delRes = await query(
            `UPDATE trip_bookings
             SET is_deleted = TRUE, updated_at = NOW()
             WHERE id = $1 AND trip_id = $2 AND couple_room_id = $3 AND is_deleted = FALSE
             RETURNING id`,
            [bookingId, tripId, roomId]
        );
        if (!delRes.rows.length) {
            return res.status(404).json({ error: 'Booking not found' });
        }

        emitStudioSync(roomId, userId, {
            tripId,
            scope: 'booking',
            action: 'delete',
            bookingId,
        });

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    getStudio,
    updateBudget,
    createItineraryItem,
    updateItineraryItem,
    revealItineraryItem,
    reorderItineraryItems,
    deleteItineraryItem,
    createExpense,
    updateExpense,
    deleteExpense,
    reactExpense,
    createBooking,
    updateBooking,
    deleteBooking,
    sanitizeItineraryForViewer,
    sanitizeExpenseForViewer,
};
