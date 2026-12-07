import { pool } from '../configs/db.js';

const CLIENT_BASE_URL = (process.env.CLIENT_URL || 'http://localhost:5173').replace(/\/+$/, '');
let tableReady = false;
let schedulerStarted = false;

async function ensureNotificationTable() {
  if (tableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notifications_log (
      id SERIAL PRIMARY KEY,
      order_id INTEGER,
      user_id TEXT,
      phone TEXT NOT NULL,
      channel TEXT NOT NULL,
      event_type TEXT NOT NULL,
      message TEXT NOT NULL,
      tracking_url TEXT,
      status TEXT NOT NULL DEFAULT 'SENT',
      provider_response JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS scheduled_order_alerts (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL,
      alert_type TEXT NOT NULL,
      trigger_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      dispatched_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (order_id, alert_type)
    );
  `);
  tableReady = true;
}

export function parseScheduledSlotTimestamp(deliverySlot) {
  if (!deliverySlot || typeof deliverySlot !== 'string') return null;
  const m = deliverySlot.match(/Scheduled:\s*(\d{4}-\d{2}-\d{2})\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return null;
  const [, dateStr, hRaw, minStr, ampm] = m;
  let h = parseInt(hRaw, 10);
  if (ampm.toUpperCase() === 'PM' && h < 12) h += 12;
  if (ampm.toUpperCase() === 'AM' && h === 12) h = 0;
  const dt = new Date(`${dateStr}T${String(h).padStart(2, '0')}:${minStr}:00`);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

export function normalizePhone(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 10) return `+91${digits}`;
  if (digits.startsWith('91') && digits.length === 12) return `+${digits}`;
  return `+${digits}`;
}

async function sendViaTwilio({ channel, to, body, mediaUrl }) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const auth = process.env.TWILIO_AUTH_TOKEN;
  const fromSms = process.env.TWILIO_SMS_FROM;
  const fromWa = process.env.TWILIO_WHATSAPP_FROM;

  if (!sid || !auth) return null;
  const from = channel === 'WHATSAPP' ? fromWa : fromSms;
  if (!from) return null;

  const formattedTo = channel === 'WHATSAPP' && !to.startsWith('whatsapp:') ? `whatsapp:${to}` : to;
  const formattedFrom = channel === 'WHATSAPP' && !from.startsWith('whatsapp:') ? `whatsapp:${from}` : from;

  const params = new URLSearchParams();
  params.append('To', formattedTo);
  params.append('From', formattedFrom);
  params.append('Body', body);
  if (channel === 'WHATSAPP' && mediaUrl && /^https?:\/\//i.test(mediaUrl)) {
    params.append('MediaUrl', mediaUrl);
  }

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${sid}:${auth}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: params
  });

  const data = await res.json();
  return { provider: 'twilio', ok: res.ok, sid: data.sid, status: data.status || res.status };
}

async function sendViaWhatsAppCloud({ to, body, mediaUrl }) {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId) return null;

  const useImagePayload = mediaUrl && /^https:\/\//i.test(mediaUrl);
  const payload = useImagePayload
    ? {
        messaging_product: 'whatsapp',
        to: to.replace(/^\+/, ''),
        type: 'image',
        image: { link: mediaUrl, caption: body }
      }
    : {
        messaging_product: 'whatsapp',
        to: to.replace(/^\+/, ''),
        type: 'text',
        text: { body }
      };

  const res = await fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  return { provider: 'meta-whatsapp-cloud', ok: res.ok, data };
}

async function dispatchChannel({ orderId, userId, phone, channel, eventType, message, trackingUrl, mediaUrl }) {
  await ensureNotificationTable();

  let status = 'SENT_SANDBOX';
  let providerResponse = { mode: 'sandbox', note: 'Logged & ready for live SMS/WhatsApp credentials' };

  try {
    if (channel === 'WHATSAPP') {
      const waCloud = await sendViaWhatsAppCloud({ to: phone, body: message, mediaUrl });
      const twilioWa = waCloud ? null : await sendViaTwilio({ channel: 'WHATSAPP', to: phone, body: message, mediaUrl });
      const live = waCloud || twilioWa;
      if (live) {
        status = live.ok ? 'SENT_LIVE' : 'FAILED_FALLBACK';
        providerResponse = live;
      }
    } else if (channel === 'SMS') {
      const twilioSms = await sendViaTwilio({ channel: 'SMS', to: phone, body: message });
      if (twilioSms) {
        status = twilioSms.ok ? 'SENT_LIVE' : 'FAILED_FALLBACK';
        providerResponse = twilioSms;
      }
    }
  } catch (err) {
    status = 'FAILED_FALLBACK';
    providerResponse = { error: err.message };
  }

  console.log(`📣 [${channel}] (${eventType}) -> ${phone} | ${message.replace(/\s+/g, ' ').slice(0, 140)}`);

  const inserted = await pool.query(
    `INSERT INTO notifications_log (order_id, user_id, phone, channel, event_type, message, tracking_url, status, provider_response)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [orderId, userId || null, phone, channel, eventType, message, trackingUrl || null, status, JSON.stringify(providerResponse)]
  );

  return inserted.rows[0];
}

function buildMessage({ eventType, order, trackingUrl, extra = {} }) {
  const name = order.customer_name || 'Customer';
  const orderRef = `#${order.id}`;
  const isScheduled = Boolean(parseScheduledSlotTimestamp(order.delivery_slot));
  const manageUrl = `${CLIENT_BASE_URL}/my-orders`;

  switch (eventType) {
    case 'ORDER_CONFIRMED':
      return isScheduled
        ? `Hi ${name}, your scheduled NR Fish Market order ${orderRef} (₹${order.amount}, ${order.delivery_slot}) is CONFIRMED! Reminders will be sent 6 hrs & 3 hrs before delivery. Manage or cancel: ${manageUrl} | Track: ${trackingUrl}`
        : `Hi ${name}, your immediate NR Fish Market order ${orderRef} (₹${order.amount}) is CONFIRMED! Track live status or manage order: ${trackingUrl} (Orders overview: ${manageUrl})`;
    case 'ORDER_CANCELLED':
      return `Hi ${name}, your NR Fish Market order ${orderRef} has been CANCELLED.${extra.refundAmount > 0 ? ` Refund of ₹${extra.refundAmount} (${extra.refundPercent || 100}%) is being processed.` : ''} Details: ${manageUrl}`;
    case 'SCHEDULED_REMINDER_6H':
      return `⏰ Reminder (6 hrs to delivery): Hi ${name}, your NR Fish Market scheduled order ${orderRef} (${order.delivery_slot}) will be delivered in ~6 hours. Full-refund cancellation ends shortly: ${manageUrl}`;
    case 'SCHEDULED_REMINDER_3H':
      return `⏰ Reminder (3 hrs to delivery): Hi ${name}, fresh catch preparation starts soon for your order ${orderRef} (${order.delivery_slot}). Half-refund window closes at 3 hrs before delivery. Track: ${trackingUrl}`;
    case 'SCHEDULED_SLOT_STARTED':
      return `🐟 Scheduled Time Arrived! Hi ${name}, your NR Fish Market order ${orderRef} (${order.delivery_slot}) is now active for fresh preparation & dispatch. Expect Packed → Shipped → Reached → Delivery OTP → Delivered alerts next. Track: ${trackingUrl}`;
    case 'ORDER_PACKED':
      return `Hi ${name}, your NR Fish Market fresh catch order ${orderRef} has been custom-cut, cleaned, ice-packed & is ready for dispatch! Track live: ${trackingUrl}`;
    case 'ORDER_SHIPPED':
      return `Hi ${name}, great news! Your fresh catch order ${orderRef} is shipped & out for delivery${extra.partnerName ? ` with ${extra.partnerName}` : ''}${extra.vehicleNo ? ` (${extra.vehicleNo})` : ''}. Track live: ${trackingUrl}`;
    case 'REACHED_LOCATION':
      return `Hi ${name}, your NR Fish Market rider${extra.partnerName ? ` (${extra.partnerName})` : ''} has reached your delivery location for order ${orderRef}. ${extra.partnerPhone ? `Call: ${extra.partnerPhone}. ` : ''}Track: ${trackingUrl}`;
    case 'DELIVERY_OTP':
      return `Your NR Fish Market delivery OTP for order ${orderRef} is ${extra.otp}. Share this code with the delivery partner after inspecting your fresh catch!`;
    case 'ORDER_DELIVERED':
      return `Your NR Fish Market order ${orderRef} has been delivered fresh! Thank you for ordering with us. View summary: ${trackingUrl}`;
    case 'POST_DELIVERY_FEEDBACK':
      return `Hi ${name}, we hope you enjoyed cooking your fresh catch from order ${orderRef}! Share quick feedback: ${CLIENT_BASE_URL}/contact-us`;
    case 'PAYMENT_QR_WHATSAPP':
      return `💳 Payment QR — NR Fish Market Order ${orderRef}\nAmount: ₹${Number(order.amount).toFixed(2)}\nScan the Dynamic QR Code${extra.qrPublicUrl ? ` (${extra.qrPublicUrl})` : ''} or pay via UPI ID: ${extra.upiId}\nUPI Direct Link: ${extra.upiLink}\nAfter paying, enter your 12-digit UTR in checkout to confirm!`;
    default:
      return `NR Fish Market update for order ${orderRef}: ${trackingUrl}`;
  }
}

async function registerScheduledOrderAlerts({ orderId, scheduledAt }) {
  if (!scheduledAt) return;
  await ensureNotificationTable();

  const now = Date.now();
  const sixHoursBefore = new Date(scheduledAt.getTime() - 6 * 60 * 60 * 1000);
  const threeHoursBefore = new Date(scheduledAt.getTime() - 3 * 60 * 60 * 1000);

  const alerts = [
    { type: 'SCHEDULED_REMINDER_6H', triggerAt: sixHoursBefore },
    { type: 'SCHEDULED_REMINDER_3H', triggerAt: threeHoursBefore },
    { type: 'SCHEDULED_SLOT_STARTED', triggerAt: scheduledAt }
  ];

  for (const item of alerts) {
    // Only queue future reminders cleanly (if created < 5 min before trigger, keep due immediately for slot start)
    const isFutureOrSlotStart = item.triggerAt.getTime() > now - 60_000 || item.type === 'SCHEDULED_SLOT_STARTED';
    if (!isFutureOrSlotStart) continue;

    await pool.query(
      `INSERT INTO scheduled_order_alerts (order_id, alert_type, trigger_at, status)
       VALUES ($1, $2, $3, 'PENDING')
       ON CONFLICT (order_id, alert_type) DO NOTHING`,
      [orderId, item.type, item.triggerAt]
    );
  }
}

async function cancelPendingScheduledAlerts(orderId) {
  await ensureNotificationTable();
  await pool.query(
    `UPDATE scheduled_order_alerts SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING'`,
    [orderId]
  );
}

export async function processDueScheduledAlerts() {
  try {
    await ensureNotificationTable();
    const dueRes = await pool.query(
      `SELECT sa.id, sa.order_id, sa.alert_type, o.status AS order_status, o.is_delivered
       FROM scheduled_order_alerts sa
       JOIN orders o ON o.id = sa.order_id
       WHERE sa.status = 'PENDING'
         AND sa.trigger_at <= NOW()
       ORDER BY sa.trigger_at ASC
       LIMIT 20`
    );

    for (const row of dueRes.rows) {
      const lowerStatus = String(row.order_status || '').toLowerCase();
      if (row.is_delivered || lowerStatus === 'cancelled' || lowerStatus.includes('delivered')) {
        await pool.query(`UPDATE scheduled_order_alerts SET status = 'SKIPPED' WHERE id = $1`, [row.id]);
        continue;
      }

      await notifyCustomerOrderEvent({ orderId: row.order_id, eventType: row.alert_type });
      await pool.query(
        `UPDATE scheduled_order_alerts SET status = 'SENT', dispatched_at = NOW() WHERE id = $1`,
        [row.id]
      );
    }
  } catch (err) {
    console.error('Scheduled Reminder Worker Error:', err.message);
  }
}

function ensureScheduledReminderWorker() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const interval = setInterval(() => {
    processDueScheduledAlerts().catch(() => {});
  }, 30_000);
  if (typeof interval.unref === 'function') interval.unref();
}

ensureScheduledReminderWorker();

export async function notifyCustomerOrderEvent({ orderId, eventType, extra = {} }) {
  try {
    const orderRes = await pool.query(
      `SELECT o.id, o.user_id, o.amount, o.delivery_slot, o.delivery_agent_name, o.delivery_agent_phone, o.delivery_vehicle_no,
              COALESCE(a.phone, u.mobile) AS phone,
              COALESCE(NULLIF(TRIM(CONCAT(a.first_name, ' ', COALESCE(a.last_name, ''))), ''), u.name, 'Customer') AS customer_name
       FROM orders o
       LEFT JOIN addresses a ON a.id::text = o.address
       LEFT JOIN public.users u ON u.id::text = o.user_id
       WHERE o.id = $1`,
      [orderId]
    );

    if (orderRes.rows.length === 0) return [];
    const order = orderRes.rows[0];

    if (eventType === 'ORDER_CONFIRMED') {
      const scheduledAt = parseScheduledSlotTimestamp(order.delivery_slot);
      if (scheduledAt) {
        await registerScheduledOrderAlerts({ orderId: order.id, scheduledAt });
      }
    } else if (eventType === 'ORDER_CANCELLED' || eventType === 'ORDER_DELIVERED') {
      await cancelPendingScheduledAlerts(order.id);
    }

    const phone = normalizePhone(extra.phone || order.phone);
    if (!phone) return [];

    const trackingUrl = `${CLIENT_BASE_URL}/track-order/${order.id}`;
    const mergedExtra = {
      partnerName: extra.partnerName || order.delivery_agent_name,
      partnerPhone: extra.partnerPhone || order.delivery_agent_phone,
      vehicleNo: extra.vehicleNo || order.delivery_vehicle_no,
      ...extra
    };

    const message = buildMessage({ eventType, order, trackingUrl, extra: mergedExtra });

    const [smsLog, waLog] = await Promise.all([
      dispatchChannel({ orderId: order.id, userId: order.user_id, phone, channel: 'SMS', eventType, message, trackingUrl }),
      dispatchChannel({ orderId: order.id, userId: order.user_id, phone, channel: 'WHATSAPP', eventType, message, trackingUrl })
    ]);

    return [smsLog, waLog];
  } catch (error) {
    console.error('Notification Dispatch Error:', error.message);
    return [];
  }
}

export async function sendWhatsAppPaymentQrNotification({ order, phone, upiId, upiLink, qrPublicUrl }) {
  const normalizedPhone = normalizePhone(phone || order.phone);
  if (!normalizedPhone) {
    return { log: null, message: '', whatsappShareUrl: null };
  }

  const trackingUrl = `${CLIENT_BASE_URL}/track-order/${order.id}`;
  const message = buildMessage({
    eventType: 'PAYMENT_QR_WHATSAPP',
    order,
    trackingUrl,
    extra: { upiId, upiLink, qrPublicUrl }
  });

  const log = await dispatchChannel({
    orderId: order.id,
    userId: order.user_id,
    phone: normalizedPhone,
    channel: 'WHATSAPP',
    eventType: 'PAYMENT_QR_WHATSAPP',
    message,
    trackingUrl: qrPublicUrl || trackingUrl,
    mediaUrl: qrPublicUrl
  });

  const waDigits = normalizedPhone.replace(/\D/g, '');
  const whatsappShareUrl = `https://wa.me/${waDigits}?text=${encodeURIComponent(message)}`;

  return { log, phone: normalizedPhone, message, whatsappShareUrl };
}

export async function sendCustomerLoginOtpSms({ mobile, userId = null, name = 'Customer', otp }) {
  const normalizedPhone = normalizePhone(mobile);
  if (!normalizedPhone) return null;

  const message = `Hi ${name}, your NR Fish Market login verification OTP is ${otp}. Valid for 5 minutes.`;
  return dispatchChannel({
    orderId: null,
    userId,
    phone: normalizedPhone,
    channel: 'SMS',
    eventType: 'CUSTOMER_LOGIN_OTP',
    message,
    trackingUrl: `${CLIENT_BASE_URL}/`
  });
}

export function schedulePostDeliveryFeedback({ orderId, delayMs }) {
  const effectiveDelay = Number.isFinite(delayMs)
    ? delayMs
    : Number(process.env.FEEDBACK_DELAY_MS || 20000);

  const timer = setTimeout(() => {
    notifyCustomerOrderEvent({ orderId, eventType: 'POST_DELIVERY_FEEDBACK' }).catch(() => {});
  }, effectiveDelay);

  if (typeof timer.unref === 'function') timer.unref();
}

export async function getOrderNotificationLogs(orderId) {
  await ensureNotificationTable();
  const [logsRes, scheduledRes] = await Promise.all([
    pool.query(
      `SELECT id, order_id, phone, channel, event_type, message, tracking_url, status, created_at
       FROM notifications_log
       WHERE order_id = $1
       ORDER BY created_at ASC`,
      [orderId]
    ),
    pool.query(
      `SELECT id, order_id, alert_type, trigger_at, status, dispatched_at, created_at
       FROM scheduled_order_alerts
       WHERE order_id = $1
       ORDER BY trigger_at ASC`,
      [orderId]
    )
  ]);

  return {
    notifications: logsRes.rows,
    scheduledAlerts: scheduledRes.rows
  };
}
