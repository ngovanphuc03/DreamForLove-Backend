/**
 * Wishlist Controller – Unit Tests
 */
const { mockQuery, mockTransaction, mockReq, mockRes, mockNext } = require('./setup');
const { list, create, markBought, remove, previewLink } = require('../src/controllers/wishlist.controller');
const {
    isPrivateOrReservedIp,
    decodeHtmlEntities,
    parseHtmlMetadata,
} = require('../src/services/linkPreview.service');

beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockReset();
    mockTransaction.mockReset();
    mockTransaction.mockImplementation(async (cb) => cb({ query: mockQuery }));
});

describe('Wishlist Controller', () => {
    // ────────────────────────────────────────────────────────
    describe('GET /wishlist (list)', () => {
        it('should return paginated wish items', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ total: 25 }] })  // COUNT
                .mockResolvedValueOnce({ rows: [{ id: 'w1', name: 'Gấu bông' }] });  // SELECT

            const req = mockReq({ query: { page: '1', limit: '20' } });
            const res = mockRes();
            const next = mockNext();

            await list(req, res, next);

            expect(mockQuery).toHaveBeenCalledTimes(2);
            // Verify pagination params
            const selectParams = mockQuery.mock.calls[1][1];
            expect(selectParams).toEqual(['uuid-room-1', 20, 0]);

            const response = res.json.mock.calls[0][0];
            expect(response.total).toBe(25);
            expect(response.page).toBe(1);
            expect(response.limit).toBe(20);
            expect(response.total_pages).toBe(2);
            expect(response.items).toHaveLength(1);
        });

        it('should clamp limit to max 50', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ total: 5 }] })
                .mockResolvedValueOnce({ rows: [] });

            const req = mockReq({ query: { page: '1', limit: '999' } });
            const res = mockRes();
            const next = mockNext();

            await list(req, res, next);

            const selectParams = mockQuery.mock.calls[1][1];
            expect(selectParams[1]).toBe(50); // clamped to max
        });

        it('should default to page 1 with limit 20', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ total: 0 }] })
                .mockResolvedValueOnce({ rows: [] });

            const req = mockReq({ query: {} });
            const res = mockRes();
            const next = mockNext();

            await list(req, res, next);

            const selectParams = mockQuery.mock.calls[1][1];
            expect(selectParams[1]).toBe(20);
            expect(selectParams[2]).toBe(0);
        });
    });

    // ────────────────────────────────────────────────────────
    describe('POST /wishlist (create)', () => {
        it('should create wish item', async () => {
            mockQuery.mockResolvedValueOnce({ rows: [{ id: 'w2', name: 'Sách mới' }] });

            const req = mockReq({
                body: { name: 'Sách mới', category: 'Sách', price: 50000, priority: 'mid' },
            });
            const res = mockRes();
            const next = mockNext();

            await create(req, res, next);

            expect(res.status).toHaveBeenCalledWith(201);
            expect(res.json).toHaveBeenCalledWith({ id: 'w2', name: 'Sách mới' });
        });
    });

    // ────────────────────────────────────────────────────────
    describe('PATCH /wishlist/:id/bought', () => {
        it('should mark item as bought', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ id: 'w1', is_bought: false }] }) // SELECT current
                .mockResolvedValueOnce({ rows: [{ id: 'w1', is_bought: true }] }) // UPDATE item
                .mockResolvedValueOnce({ rows: [{ love_coins: 20 }] }) // lock room
                .mockResolvedValueOnce({ rows: [{ total: 0 }] }) // sum today
                .mockResolvedValueOnce({ rows: [{ id: 'reward-1', coins_awarded: 5 }] }) // insert reward
                .mockResolvedValueOnce({ rows: [{ love_coins: 25 }] }) // update coins
                .mockResolvedValueOnce({ rows: [] }); // inventory

            const req = mockReq({ params: { id: 'w1' } });
            const res = mockRes();
            const next = mockNext();

            await markBought(req, res, next);

            expect(mockQuery.mock.calls[1][0]).toMatch(/is_bought = \$3/);
            expect(mockQuery.mock.calls[1][1][2]).toBe(true);
            expect(res.json).toHaveBeenCalledWith({ id: 'w1', is_bought: true, reward_coins: 0 });
        });

        it('should unmark item when is_bought=false', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [{ id: 'w1', is_bought: true }] })
                .mockResolvedValueOnce({ rows: [{ id: 'w1', is_bought: false, bought_at: null }] });

            const req = mockReq({
                params: { id: 'w1' },
                body: { is_bought: false },
            });
            const res = mockRes();
            const next = mockNext();

            await markBought(req, res, next);

            const sql = mockQuery.mock.calls[1][0];
            const params = mockQuery.mock.calls[1][1];
            expect(sql).toMatch(/bought_at = CASE WHEN \$3 THEN NOW\(\) ELSE NULL END/);
            expect(params[2]).toBe(false);
            expect(res.json).toHaveBeenCalledWith({ id: 'w1', is_bought: false, bought_at: null, reward_coins: 0 });
        });

        it('should return 404 for non-existent item', async () => {
            mockQuery.mockResolvedValueOnce({ rows: [] });

            const req = mockReq({ params: { id: 'invalid' } });
            const res = mockRes();
            const next = mockNext();

            await markBought(req, res, next);

            expect(res.status).toHaveBeenCalledWith(404);
        });
    });

    // ────────────────────────────────────────────────────────
    describe('DELETE /wishlist/:id', () => {
        it('should soft-delete item', async () => {
            mockQuery.mockResolvedValueOnce({ rows: [{ id: 'w1', name: 'Gấu bông', is_deleted: true }] });

            const req = mockReq({ params: { id: 'w1' } });
            const res = mockRes();
            const next = mockNext();

            await remove(req, res, next);

            expect(mockQuery.mock.calls[0][0]).toMatch(/is_deleted = TRUE/);
            expect(mockQuery.mock.calls[0][1]).toEqual(['w1', 'uuid-room-1', 'uuid-user-a']);
            expect(res.json).toHaveBeenCalledWith({ success: true });
        });

        it('should return 403 when trying to delete partner item', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [] })
                .mockResolvedValueOnce({ rows: [{ id: 'w1', added_by: 'uuid-user-2' }] });

            const req = mockReq({ params: { id: 'w1' } });
            const res = mockRes();
            const next = mockNext();

            await remove(req, res, next);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(res.json).toHaveBeenCalledWith({
                error: 'Bạn chỉ có thể xóa wishlist của mình / You can only delete your own wishlist item',
            });
        });

        it('should return 404 when item not found', async () => {
            mockQuery
                .mockResolvedValueOnce({ rows: [] })
                .mockResolvedValueOnce({ rows: [] });

            const req = mockReq({ params: { id: 'invalid' } });
            const res = mockRes();
            const next = mockNext();

            await remove(req, res, next);

            expect(res.status).toHaveBeenCalledWith(404);
        });
    });

    // ────────────────────────────────────────────────────────
    describe('linkPreview.service & POST /wishlist/preview-link', () => {
        it('should block private, loopback, metadata, and IPv4-mapped reserved IPs', () => {
            expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
            expect(isPrivateOrReservedIp('10.0.0.5')).toBe(true);
            expect(isPrivateOrReservedIp('172.16.0.1')).toBe(true);
            expect(isPrivateOrReservedIp('192.168.1.1')).toBe(true);
            expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
            expect(isPrivateOrReservedIp('100.64.0.1')).toBe(true);
            expect(isPrivateOrReservedIp('::1')).toBe(true);
            expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
            expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
            expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
            expect(isPrivateOrReservedIp('::ffff:7f00:1')).toBe(true);
            expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
            expect(isPrivateOrReservedIp('1.1.1.1')).toBe(false);
        });

        it('should decode common and numeric HTML entities', () => {
            expect(decodeHtmlEntities('Son &amp; Kem &#39;Mềm&#39; &quot;Pro&quot; &#x2728;'))
                .toBe("Son & Kem 'Mềm' \"Pro\" ✨");
        });

        it('should extract OpenGraph metadata and resolve relative image URL', () => {
            const html = `
              <html><head>
                <meta property="og:title" content="Nước hoa &amp; Dưỡng thể" />
                <meta property="og:image" content="/cdn/product-main.jpg" />
                <meta property="product:price:amount" content="890000" />
              </head></html>
            `;
            const res = parseHtmlMetadata(html, 'https://example-shop.vn/item/123');
            expect(res.ok).toBe(true);
            expect(res.blocked).toBe(false);
            expect(res.title).toBe('Nước hoa & Dưỡng thể');
            expect(res.image_url).toBe('https://example-shop.vn/cdn/product-main.jpg');
            expect(res.price).toBe(890000);
        });

        it('should extract Product JSON-LD fallback when OpenGraph tags are absent', () => {
            const html = `
              <html><head>
                <script type="application/ld+json">
                  {
                    "@type": "Product",
                    "name": "Tai nghe Bluetooth Retro",
                    "image": ["https://cdn.shop.vn/headphone.webp"],
                    "offers": { "@type": "Offer", "price": "1290000" }
                  }
                </script>
              </head></html>
            `;
            const res = parseHtmlMetadata(html, 'https://shop.vn/p/headphone');
            expect(res.ok).toBe(true);
            expect(res.title).toBe('Tai nghe Bluetooth Retro');
            expect(res.image_url).toBe('https://cdn.shop.vn/headphone.webp');
            expect(res.price).toBe(1290000);
        });

        it('should detect bot/captcha challenge pages as blocked without bypassing', () => {
            const html = '<html><head><title>Just a moment...</title></head><body>cf-browser-verification</body></html>';
            const res = parseHtmlMetadata(html, 'https://shopee.vn/product/123');
            expect(res.ok).toBe(false);
            expect(res.blocked).toBe(true);
            expect(res.site_name).toBe('Shopee');
        });

        it('should reject localhost/private URLs with HTTP 400 in previewLink controller', async () => {
            const req = mockReq({ body: { url: 'http://127.0.0.1:8080/secret' } });
            const res = mockRes();
            const next = mockNext();

            await previewLink(req, res, next);

            expect(res.status).toHaveBeenCalledWith(400);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: expect.any(String) })
            );
        });
    });
});
