/**
 * Trip Controller – Unit Tests
 */
const { mockQuery, mockTransaction, mockReq, mockRes, mockNext } = require('./setup');
const { list, create, update, markDone, remove, headingOut } = require('../src/controllers/trip.controller');
const {
    sanitizeItineraryForViewer,
    getStudio,
    createExpense,
    createBooking,
    updateExpense,
} = require('../src/controllers/tripStudio.controller');

beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockReset();
    mockTransaction.mockReset();
    mockTransaction.mockImplementation(async (cb) => cb({ query: mockQuery }));
});

describe('Trip Controller', () => {
    describe('GET /trips (list)', () => {
        it('should return paginated trips', async () => {
            const trips = [
                { id: 't1', title: 'Đà Lạt', location: 'Vietnam', is_done: false },
                { id: 't2', title: 'Tokyo', location: 'Japan', is_done: true },
            ];
            mockQuery
                .mockResolvedValueOnce({ rows: [{ total: 2 }] })
                .mockResolvedValueOnce({ rows: trips });

            const req = mockReq({ query: { page: '1', limit: '10' } });
            const res = mockRes();
            const next = mockNext();

            await list(req, res, next);

            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    items: expect.arrayContaining([expect.objectContaining({ id: 't1' })]),
                })
            );
        });

        it('should use default pagination values', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ total: 0 }] })
                .mockResolvedValueOnce({ rows: [] });

            const req = mockReq({ query: {} });
            const res = mockRes();
            const next = mockNext();

            await list(req, res, next);

            expect(res.json).toHaveBeenCalled();
        });

        it('should call next on error', async () => {
            const err = new Error('DB error');
            mockQuery.mockRejectedValueOnce(err);

            const req = mockReq();
            const res = mockRes();
            const next = mockNext();

            await list(req, res, next);

            expect(next).toHaveBeenCalledWith(err);
        });
    });

    describe('POST /trips (create)', () => {
        it('should create a trip and return 201', async () => {
            const trip = { id: 't1', title: 'Đà Lạt', location: 'Vietnam' };
            mockQuery.mockResolvedValueOnce({ rows: [trip] });

            const req = mockReq({
                body: { title: 'Đà Lạt', location: 'Vietnam', note: 'Fun trip' },
            });
            const res = mockRes();
            const next = mockNext();

            await create(req, res, next);

            expect(res.status).toHaveBeenCalledWith(201);
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 't1' }));
        });
    });

    describe('PATCH /trips/:id (update)', () => {
        it('should update and return the trip', async () => {
            const updated = { id: 't1', title: 'Updated', location: 'Hanoi' };
            mockQuery.mockResolvedValueOnce({ rows: [updated] });

            const req = mockReq({
                params: { id: 't1' },
                body: { title: 'Updated' },
            });
            const res = mockRes();
            const next = mockNext();

            await update(req, res, next);

            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ title: 'Updated' }));
        });

        it('should return 404 when trip not found', async () => {
            mockQuery.mockResolvedValueOnce({ rows: [] });

            const req = mockReq({ params: { id: 'xxx' }, body: {} });
            const res = mockRes();
            const next = mockNext();

            await update(req, res, next);

            expect(res.status).toHaveBeenCalledWith(404);
        });
    });

    describe('DELETE /trips/:id (remove)', () => {
        it('should soft-delete the trip', async () => {
            mockQuery.mockResolvedValueOnce({ rows: [{ id: 't1', is_deleted: true }], rowCount: 1 });

            const req = mockReq({ params: { id: 't1' } });
            const res = mockRes();
            const next = mockNext();

            await remove(req, res, next);

            expect(res.json).toHaveBeenCalledWith({ success: true });
        });
    });

    describe('PATCH /trips/:id/done (markDone)', () => {
        it('should toggle done status', async () => {
            const trip = { id: 't1', is_done: true };
            mockQuery
                .mockResolvedValueOnce({ rows: [{ id: 't1', is_done: false }] }) // SELECT current
                .mockResolvedValueOnce({ rows: [trip] }) // UPDATE trip
                .mockResolvedValueOnce({ rows: [{ love_coins: 30 }] }) // lock room
                .mockResolvedValueOnce({ rows: [{ total: 0 }] }) // sum today
                .mockResolvedValueOnce({ rows: [{ id: 'reward-1', coins_awarded: 10 }] }) // insert reward
                .mockResolvedValueOnce({ rows: [{ love_coins: 40 }] }) // update coins
                .mockResolvedValueOnce({ rows: [] }); // inventory

            const req = mockReq({
                params: { id: 't1' },
                body: { is_done: true },
            });
            const res = mockRes();
            const next = mockNext();

            await markDone(req, res, next);

            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ is_done: true }));
        });
    });

    describe('POST /trips/:id/heading-out (headingOut)', () => {
        it('resolves partner using user_a_id and user_b_id', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ id: 't1', title: 'Đà Lạt', location: 'Lâm Đồng' }] })
                .mockResolvedValueOnce({ rows: [{ fcm_token: null }] });

            const req = mockReq({
                params: { id: 't1' },
                body: { travel_mode: 'Ô tô', emoji: '🚗' },
                dbUser: { id: 'user-a', display_name: 'Phúc' },
                coupleRoom: { id: 'room-1', user_a_id: 'user-a', user_b_id: 'user-b' },
            });
            const res = mockRes();
            const next = mockNext();

            await headingOut(req, res, next);

            expect(mockQuery).toHaveBeenNthCalledWith(
                2,
                'SELECT fcm_token FROM users WHERE id = $1',
                ['user-b']
            );
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        });
    });

    describe('Travel Studio (sanitizeItineraryForViewer & getStudio & createExpense)', () => {
        it('masks unrevealed secret itinerary stop for partner but keeps full content for author', () => {
            const secretItem = {
                id: 'it-1',
                added_by: 'user-a',
                title: 'Nhà hàng Cầu Gỗ lãng mạn',
                location_name: '123 Trần Hưng Đạo',
                note: 'Đặt bàn tầng thượng',
                estimated_cost: 900000,
                is_secret: true,
                secret_hint: 'Mặc váy trắng nhé',
                secret_revealed: false,
            };

            const forPartner = sanitizeItineraryForViewer(secretItem, 'user-b');
            expect(forPartner.title).toContain('Bí mật');
            expect(forPartner.location_name).toBe('');
            expect(forPartner.note).toBeNull();
            expect(forPartner.estimated_cost).toBeNull();
            expect(forPartner.secret_hint).toBe('Mặc váy trắng nhé');

            const forAuthor = sanitizeItineraryForViewer(secretItem, 'user-a');
            expect(forAuthor.title).toBe('Nhà hàng Cầu Gỗ lãng mạn');

            const revealedForPartner = sanitizeItineraryForViewer(
                { ...secretItem, secret_revealed: true },
                'user-b'
            );
            expect(revealedForPartner.title).toBe('Nhà hàng Cầu Gỗ lãng mạn');
        });

        it('returns studio payload with masked secrets for partner', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ id: 't1', title: 'Đà Lạt 3N2Đ' }] })
                .mockResolvedValueOnce({
                    rows: [
                        { id: 'user-a', display_name: 'Phúc', avatar_url: null },
                        { id: 'user-b', display_name: 'Linh', avatar_url: null },
                    ],
                })
                .mockResolvedValueOnce({
                    rows: [{
                        id: 'it-1',
                        added_by: 'user-a',
                        title: 'Bí mật ăn tối',
                        location_name: 'Quán X',
                        is_secret: true,
                        secret_revealed: false,
                        secret_hint: 'Đem áo ấm',
                    }],
                })
                .mockResolvedValueOnce({ rows: [] })
                .mockResolvedValueOnce({ rows: [{ id: 'bk-1', booking_type: 'hotel', title: 'Homestay Thông Reo', confirmation_code: 'DL-9988' }] });

            const req = mockReq({
                params: { id: 't1' },
                dbUser: { id: 'user-b', display_name: 'Linh' },
                coupleRoom: { id: 'room-1', user_a_id: 'user-a', user_b_id: 'user-b' },
            });
            const res = mockRes();
            const next = mockNext();

            await getStudio(req, res, next);

            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    bookings: [expect.objectContaining({ id: 'bk-1', confirmation_code: 'DL-9988' })],
                    itinerary_items: [
                        expect.objectContaining({
                            id: 'it-1',
                            location_name: '',
                            secret_hint: 'Đem áo ấm',
                        }),
                    ],
                })
            );
        });

        it('creates shared_fund expense with null paid_by_user_id', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ id: 't1', title: 'Đà Lạt' }] })
                .mockResolvedValueOnce({
                    rows: [{ id: 'ex-1', amount: 350000, split_mode: 'shared_fund', paid_by_user_id: null }],
                });

            const req = mockReq({
                params: { id: 't1' },
                dbUser: { id: 'user-a', display_name: 'Phúc' },
                coupleRoom: { id: 'room-1', user_a_id: 'user-a', user_b_id: 'user-b' },
                body: { title: 'Lẩu gà lá é', amount: 350000, category: 'food', split_mode: 'shared_fund' },
            });
            const res = mockRes();
            const next = mockNext();

            await createExpense(req, res, next);

            expect(res.status).toHaveBeenCalledWith(201);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ split_mode: 'shared_fund', paid_by_user_id: null })
            );
        });

        it('creates Booking Vault entry and updates multi-currency custom_ratio expense', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ id: 't1', title: 'Bangkok 4N3Đ' }] })
                .mockResolvedValueOnce({
                    rows: [{
                        id: 'bk-1',
                        booking_type: 'flight',
                        title: 'VN601 SGN → BKK',
                        confirmation_code: 'ABC123',
                        payment_status: 'paid',
                    }],
                });

            const bkReq = mockReq({
                params: { id: 't1' },
                dbUser: { id: 'user-a', display_name: 'Phúc' },
                coupleRoom: { id: 'room-1', user_a_id: 'user-a', user_b_id: 'user-b' },
                body: {
                    booking_type: 'flight',
                    title: 'VN601 SGN → BKK',
                    confirmation_code: 'ABC123',
                    payment_status: 'paid',
                },
            });
            const bkRes = mockRes();
            await createBooking(bkReq, bkRes, mockNext());
            expect(bkRes.status).toHaveBeenCalledWith(201);
            expect(bkRes.json).toHaveBeenCalledWith(
                expect.objectContaining({ confirmation_code: 'ABC123' })
            );

            mockQuery
                .mockResolvedValueOnce({
                    rows: [{
                        id: 'ex-2',
                        title: 'Pad Thai',
                        amount: 750000,
                        category: 'food',
                        split_mode: 'equal',
                        paid_by_user_id: 'user-a',
                        currency: 'VND',
                        exchange_rate: 1,
                        original_amount: null,
                        user_a_share_pct: 50,
                        note: null,
                        receipt_image_base64: null,
                    }],
                })
                .mockResolvedValueOnce({
                    rows: [{
                        id: 'ex-2',
                        title: 'Pad Thai',
                        amount: 750000,
                        currency: 'THB',
                        exchange_rate: 750,
                        original_amount: 1000,
                        split_mode: 'custom_ratio',
                        user_a_share_pct: 70,
                    }],
                });

            const updReq = mockReq({
                params: { id: 't1', expenseId: 'ex-2' },
                dbUser: { id: 'user-a', display_name: 'Phúc' },
                coupleRoom: { id: 'room-1', user_a_id: 'user-a', user_b_id: 'user-b' },
                body: {
                    currency: 'THB',
                    exchange_rate: 750,
                    original_amount: 1000,
                    split_mode: 'custom_ratio',
                    user_a_share_pct: 70,
                },
            });
            const updRes = mockRes();
            await updateExpense(updReq, updRes, mockNext());
            expect(updRes.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    currency: 'THB',
                    split_mode: 'custom_ratio',
                    user_a_share_pct: 70,
                })
            );
        });
    });
});
