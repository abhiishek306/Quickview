import Stripe from 'stripe';
import { env, loadTestModeEnabled } from '../configs/env.js';
import { logger } from '../services/logger.js';
import { confirmPaidBooking } from '../services/bookingConfirmation.js';
import { recordBookingRefund } from '../services/ledger.js';
import RefundOutbox from '../models/RefundOutbox.js';

const getPaymentIntentId = (paymentIntent) => {
    if (typeof paymentIntent === 'string') {
        return paymentIntent;
    }
    return paymentIntent?.id || null;
};

const processPaidMetadata = async (metadata, paymentIntentId) => {
    const bookingId = metadata?.bookingId;
    if (!bookingId) {
        logger.error('Paid Stripe event is missing bookingId metadata');
        return;
    }

    const seatIds = typeof metadata.seatIds === 'string'
        ? metadata.seatIds.split(',').filter(Boolean)
        : [];
    const result = await confirmPaidBooking({
        bookingId,
        userId: metadata.userId || '',
        showId: metadata.showId || '',
        seatIds,
        fencingToken: metadata.fencingToken || 'missing',
        paymentIntentId,
    });

    if (result.status === 'not_found') {
        logger.error({ bookingId }, 'Paid Stripe event references a missing booking');
    }
};

export const stripeWebhooks = async (request, response) => {
    const startedAt = process.hrtime.bigint();
    const stripe = new Stripe(env.STRIPE_SECRET_KEY);
    let event;

    try {
        event = stripe.webhooks.constructEvent(
            request.body,
            request.headers['stripe-signature'],
            env.STRIPE_WEBHOOK_SECRET,
        );
    } catch (error) {
        return response.status(400).send(`Webhook Error:${error.message}`);
    }

    try {
        switch (event.type) {
            case 'checkout.session.completed':
            case 'checkout.session.async_payment_succeeded': {
                const checkoutSession = event.data.object;
                if (checkoutSession.payment_status === 'paid') {
                    await processPaidMetadata(
                        checkoutSession.metadata,
                        getPaymentIntentId(checkoutSession.payment_intent),
                    );
                }
                break;
            }
            case 'payment_intent.succeeded': {
                const paymentIntent = event.data.object;
                await processPaidMetadata(paymentIntent.metadata, paymentIntent.id);
                break;
            }
            case 'refund.updated': {
                const refund = event.data.object;
                if (refund.status === 'succeeded' && refund.metadata?.bookingId) {
                    await recordBookingRefund({
                        bookingId: refund.metadata.bookingId,
                        refundId: refund.id,
                        amountMinorUnits: refund.amount,
                        intentIdempotencyKey: refund.metadata.fencingToken
                            ? `refund_expired_${refund.metadata.bookingId}_${refund.metadata.fencingToken}`
                            : undefined,
                    });
                } else if (
                    (refund.status === 'failed' || refund.status === 'canceled')
                    && refund.metadata?.bookingId
                    && refund.metadata?.fencingToken
                ) {
                    await RefundOutbox.updateOne(
                        {
                            $or: [
                                { stripeRefundId: refund.id },
                                { idempotencyKey: `refund_expired_${refund.metadata.bookingId}_${refund.metadata.fencingToken}` },
                            ],
                        },
                        {
                            $set: {
                                state: 'failed',
                                stripeRefundId: refund.id,
                                leaseUntil: null,
                                leaseToken: null,
                                lastError: `Stripe refund status: ${refund.status}`,
                            },
                        },
                    );
                    logger.error({
                        bookingId: refund.metadata.bookingId,
                        refundId: refund.id,
                        refundStatus: refund.status,
                    }, 'Stripe refund failed; manual intervention required');
                }
                break;
            }
            default:
                logger.info({ eventType: event.type }, 'Unhandled Stripe event type');
        }

        const webhookLatencyMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        if (loadTestModeEnabled) {
            return response.json({ received: true, timings: { webhookProcessingLatencyMs: webhookLatencyMs } });
        }
        return response.json({ received: true });
    } catch (error) {
        logger.error({ error, eventId: event.id }, 'Stripe webhook processing failed');
        return response.status(500).send('Internal Server Error');
    }
};