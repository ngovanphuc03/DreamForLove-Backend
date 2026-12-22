const admin = require('firebase-admin');
const logger = require('./logger');

let initialized = false;
let devMode = false;   // true when Firebase is unavailable (dev without real credentials)

function initFirebase() {
    if (initialized) return;

    const isDev = process.env.NODE_ENV !== 'production';
    const pk = process.env.FIREBASE_PRIVATE_KEY ?? '';
    const isPlaceholder = pk.includes('PLACEHOLDER') || pk.trim() === '';

    if (isDev && isPlaceholder) {
        devMode = true;
        initialized = true;
        logger.warn('⚠️  Firebase: using DEV stub (no real credentials). '
            + 'Auth verification is DISABLED – do NOT use in production.');
        return;
    }

    admin.initializeApp({
        credential: admin.credential.cert({
            projectId: process.env.FIREBASE_PROJECT_ID,
            privateKey: pk.replace(/\\n/g, '\n'),
            clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        }),
    });

    initialized = true;
    logger.info('✅ Firebase Admin SDK initialized');
}

async function verifyIdToken(token) {
    if (devMode) {
        // Dev stub: accept any token starting with 'dev_' as a uid
        if (token?.startsWith('dev_')) {
            return { uid: token.slice(4), email: `${token.slice(4)}@dev.local` };
        }
        throw Object.assign(new Error('DEV mode: pass "dev_<uid>" as Bearer token'), { code: 'auth/dev-mode' });
    }
    return admin.auth().verifyIdToken(token);
}

async function sendPushNotification(arg1, arg2) {
    let token, title, body, data;
    if (typeof arg1 === 'string') {
        token = arg1;
        title = arg2?.title;
        body = arg2?.body;
        data = arg2?.data;
    } else if (typeof arg1 === 'object' && arg1 !== null) {
        token = arg1.token;
        title = arg1.title;
        body = arg1.body;
        data = arg1.data;
    }

    if (!token) {
        logger.warn('[FCM] sendPushNotification skipped: missing device token');
        return false;
    }

    if (devMode) {
        logger.debug(`[FCM stub] → token=${token} title="${title}" body="${body}"`);
        return true;
    }

    // FCM data values MUST all be strings
    const stringData = Object.fromEntries(
        Object.entries(data ?? {}).map(([k, v]) => [k, String(v)])
    );

    const pushType = String(stringData.type || 'general').toLowerCase();
    const isPeriodPush = pushType.startsWith('period_');
    const isUrgentHeartbeat =
        pushType === 'heartbeat_ping' ||
        pushType === 'warm_hug' ||
        pushType === 'cardiac_surge' ||
        pushType === 'partner_reaction' ||
        pushType === 'period_sos';
    const collapseKey = `love_update_${pushType}`;
    const channelId = isPeriodPush ? 'period_reminder_channel' : 'heartbeat_channel';

    // AndroidConfig.ttl is in MILLISECONDS (86,400,000 ms = 24 hours)
    // Omit collapseKey for urgent heartbeats so FCM never drops consecutive pulses in Doze mode.
    const primaryMessage = {
        token,
        notification: { title, body },
        data: stringData,
        android: {
            priority: 'high',
            ttl: 24 * 60 * 60 * 1000,
            ...(isUrgentHeartbeat ? {} : { collapseKey }),
            directBootOk: true,
            notification: {
                channelId,
                sound: 'default',
                priority: 'high',
                ...(isPeriodPush ? { visibility: 'private' } : {}),
                clickAction: 'FLUTTER_NOTIFICATION_CLICK',
            },
        },
        apns: {
            headers: {
                'apns-priority': '10',
                'apns-push-type': 'alert',
                'apns-expiration': `${Math.floor(Date.now() / 1000) + (60 * 60 * 24)}`,
            },
            payload: {
                aps: {
                    sound: 'default',
                    badge: 1,
                    contentAvailable: true,
                },
            },
        },
    };

    try {
        await admin.messaging().send(primaryMessage);
        return true;
    } catch (err) {
        logger.error(`[FCM] primary send failed: code=${err.code || 'unknown'} message=${err.message}`);
        if (
            err.code === 'messaging/registration-token-not-registered' ||
            err.code === 'messaging/invalid-registration-token'
        ) {
            try {
                const { query } = require('./database');
                await query('UPDATE users SET fcm_token = NULL, updated_at = NOW() WHERE fcm_token = $1', [token]);
                logger.info('[FCM] Cleared stale unregistered FCM token from database');
            } catch (dbErr) {
                logger.warn(`[FCM] Failed to clear stale token: ${dbErr.message}`);
            }
            return false;
        }
    }

    // Fallback payload (minimal) to maximize deliverability.
    try {
        const fallbackMessage = {
            token,
            notification: { title, body },
            data: stringData,
        };
        await admin.messaging().send(fallbackMessage);
        logger.warn('[FCM] Sent using fallback payload');
        return true;
    } catch (err) {
        logger.error(`[FCM] fallback send failed: code=${err.code || 'unknown'} message=${err.message}`);
        return false;
    }
}

async function deleteFirebaseUser(uid) {
    if (devMode) {
        logger.warn(`[FCM stub] deleteFirebaseUser(${uid}) – skipped in dev mode`);
        return;
    }
    await admin.auth().deleteUser(uid);
    logger.info(`[Firebase] Deleted user: ${uid}`);
}

module.exports = { initFirebase, verifyIdToken, sendPushNotification, deleteFirebaseUser };
