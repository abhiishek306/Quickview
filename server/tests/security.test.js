import assert from 'node:assert/strict';
import test from 'node:test';

process.env.NODE_ENV = 'development';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/quickview';
process.env.TMDB_API_KEY = 'test-tmdb-key';
process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_placeholder';
process.env.DEV_BOOKING_USER_ID = 'dev-user';

const { createBooking } = await import('../controllers/bookingController.js');
const { addShow } = await import('../controllers/showController.js');
const { getUserBookings } = await import('../controllers/userController.js');
const { protectAdmin } = await import('../middleware/auth.js');
const { CHECKOUT_SESSION_TTL_SECONDS, DEFAULT_HOLD_TTL_MS } = await import('../services/seatLocks.js');

const createResponse = () => ({
    statusCode: 200,
    body: undefined,
    status(statusCode) {
        this.statusCode = statusCode;
        return this;
    },
    json(body) {
        this.body = body;
        return this;
    },
});

const getFutureSchedule = () => {
    const date = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const dateString = [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, '0'),
        String(date.getDate()).padStart(2, '0'),
    ].join('-');
    const timeString = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    return [{ date: dateString, time: [timeString] }];
};

test('anonymous development requests cannot create bookings or read user bookings', async () => {
    const bookingResponse = createResponse();
    await createBooking({ body: {} }, bookingResponse);
    assert.equal(bookingResponse.statusCode, 401);

    const userBookingsResponse = createResponse();
    await getUserBookings({ auth: undefined }, userBookingsResponse);
    assert.equal(userBookingsResponse.statusCode, 401);
});

test('admin authorization rejects requests without an authenticated user', async () => {
    const response = createResponse();
    await protectAdmin({ auth: () => ({ userId: null }) }, response, () => {
        assert.fail('Unauthenticated requests must not reach the route handler.');
    });
    assert.equal(response.statusCode, 401);
});

test('show creation rejects invalid prices and calendar dates before database access', async () => {
    const invalidPriceResponse = createResponse();
    await addShow({
        body: { movieId: 123, showsInput: getFutureSchedule(), showPrice: 0 },
    }, invalidPriceResponse);
    assert.equal(invalidPriceResponse.statusCode, 400);

    const invalidDateResponse = createResponse();
    await addShow({
        body: { movieId: 123, showsInput: [{ date: '2030-02-30', time: ['12:00'] }], showPrice: 10 },
    }, invalidDateResponse);
    assert.equal(invalidDateResponse.statusCode, 400);
});

test('seat holds outlast the configured Stripe Checkout Session lifetime', () => {
    assert.ok(DEFAULT_HOLD_TTL_MS > CHECKOUT_SESSION_TTL_SECONDS * 1000);
});
