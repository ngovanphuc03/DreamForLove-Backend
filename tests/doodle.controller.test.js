/**
 * Doodle Controller – Unit Tests
 */
const { mockQuery, mockReq, mockRes, mockNext } = require('./setup');
const {
    getLatestDoodle,
    getDoodleHistory,
    getDoodleById,
    createDoodle,
    deleteDoodle,
} = require('../src/controllers/doodle.controller');

beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockReset();
});

describe('Doodle Controller', () => {
    describe('GET /api/doodles/latest', () => {
        it('should return the latest doodle for the couple room', async () => {
            const mockDoodle = {
                id: 'd-1',
                couple_room_id: 'room-1',
                sender_id: 'user-1',
                sender_name: 'Anh yêu',
                strokes_data: [{ points: [{ x: 10, y: 10, t: 0 }] }],
                image_base64: 'base64data',
                is_chain: false,
            };

            mockQuery.mockResolvedValueOnce({ rows: [mockDoodle] });

            const req = mockReq();
            const res = mockRes();
            const next = mockNext();

            await getLatestDoodle(req, res, next);

            expect(res.json).toHaveBeenCalledWith({ doodle: mockDoodle });
        });

        it('should return null when no doodle exists', async () => {
            mockQuery.mockResolvedValueOnce({ rows: [] });

            const req = mockReq();
            const res = mockRes();
            const next = mockNext();

            await getLatestDoodle(req, res, next);

            expect(res.json).toHaveBeenCalledWith({ doodle: null });
        });
    });

    describe('GET /api/doodles/history', () => {
        it('should return paginated doodle history', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ count: '2' }] })
                .mockResolvedValueOnce({
                    rows: [
                        { id: 'd-1', sender_name: 'Anh' },
                        { id: 'd-2', sender_name: 'Em' },
                    ],
                });

            const req = mockReq({ query: { page: '1', limit: '10' } });
            const res = mockRes();
            const next = mockNext();

            await getDoodleHistory(req, res, next);

            const data = res.json.mock.calls[0][0];
            expect(data.doodles.length).toBe(2);
            expect(data.pagination.total).toBe(2);
        });
    });

    describe('GET /api/doodles/:id', () => {
        it('should return single doodle when found', async () => {
            const mockDoodle = { id: 'd-1', couple_room_id: 'room-1' };
            mockQuery.mockResolvedValueOnce({ rows: [mockDoodle] });

            const req = mockReq({ params: { id: 'd-1' } });
            const res = mockRes();
            const next = mockNext();

            await getDoodleById(req, res, next);

            expect(res.json).toHaveBeenCalledWith({ doodle: mockDoodle });
        });

        it('should return 404 when doodle not found', async () => {
            mockQuery.mockResolvedValueOnce({ rows: [] });

            const req = mockReq({ params: { id: 'not-found' } });
            const res = mockRes();
            const next = mockNext();

            await getDoodleById(req, res, next);

            expect(res.status).toHaveBeenCalledWith(404);
        });
    });

    describe('POST /api/doodles', () => {
        it('should create doodle and return 201', async () => {
            const created = {
                id: 'd-new',
                couple_room_id: 'room-1',
                sender_id: 'user-1',
                is_chain: false,
            };
            mockQuery.mockResolvedValueOnce({ rows: [created] });

            const req = mockReq({
                body: {
                    strokes_data: [{ points: [] }],
                    image_base64: 'abc',
                },
            });
            const res = mockRes();
            const next = mockNext();

            await createDoodle(req, res, next);

            expect(res.status).toHaveBeenCalledWith(201);
            expect(res.json).toHaveBeenCalledWith({
                success: true,
                doodle: created,
            });
        });

        it('should create co-op chain doodle when is_chain is true', async () => {
            const created = {
                id: 'd-chain',
                couple_room_id: 'room-1',
                sender_id: 'user-1',
                is_chain: true,
                parent_doodle_id: 'd-prev',
            };
            mockQuery
                .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] })
                .mockResolvedValueOnce({ rows: [created] });

            const req = mockReq({
                body: {
                    strokes_data: [{ points: [] }],
                    image_base64: 'abc',
                    is_chain: true,
                    parent_doodle_id: 'd-prev',
                },
            });
            const res = mockRes();
            const next = mockNext();

            await createDoodle(req, res, next);

            expect(res.status).toHaveBeenCalledWith(201);
            expect(res.json.mock.calls[0][0].doodle.is_chain).toBe(true);
        });

        it('should return 413 when strokes_data exceeds stroke limit', async () => {
            const tooManyStrokes = Array.from({ length: 1201 }, () => ({ points: [] }));
            const req = mockReq({
                body: { strokes_data: tooManyStrokes },
            });
            const res = mockRes();
            const next = mockNext();

            await createDoodle(req, res, next);

            expect(res.status).toHaveBeenCalledWith(413);
        });

        it('should return 413 when image_base64 exceeds size limit', async () => {
            const req = mockReq({
                body: { image_base64: 'a'.repeat(3500001) },
            });
            const res = mockRes();
            const next = mockNext();

            await createDoodle(req, res, next);

            expect(res.status).toHaveBeenCalledWith(413);
        });

        it('should persist explicit paper_style on created doodle', async () => {
            const created = { id: 'd-paper', paper_style: 'darkNeon', strokes_data: [] };
            mockQuery.mockResolvedValueOnce({ rows: [created] });

            const req = mockReq({
                body: {
                    strokes_data: [{ points: [{ x: 10, y: 10, t: 0 }] }],
                    image_base64: 'abc',
                    paper_style: 'darkNeon',
                },
            });
            const res = mockRes();
            const next = mockNext();

            await createDoodle(req, res, next);

            expect(res.status).toHaveBeenCalledWith(201);
            expect(mockQuery.mock.calls[0][1][8]).toBe('darkNeon');
        });
    });

    describe('DELETE /api/doodles/:id', () => {
        it('should delete doodle and return success', async () => {
            mockQuery.mockResolvedValueOnce({ rows: [{ id: 'd-del' }] });

            const req = mockReq({ params: { id: 'd-del' } });
            const res = mockRes();
            const next = mockNext();

            await deleteDoodle(req, res, next);

            expect(res.json).toHaveBeenCalledWith({ success: true, id: 'd-del' });
        });

        it('should return 404 when doodle does not exist', async () => {
            mockQuery.mockResolvedValueOnce({ rows: [] });

            const req = mockReq({ params: { id: 'missing' } });
            const res = mockRes();
            const next = mockNext();

            await deleteDoodle(req, res, next);

            expect(res.status).toHaveBeenCalledWith(404);
        });
    });
});
