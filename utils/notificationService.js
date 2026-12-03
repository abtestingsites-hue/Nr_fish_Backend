import { pool } from '../configs/db.js';

const CLIENT_BASE_URL = (process.env.CLIENT_URL || 'http://localhost:5173').replace(/\/+$/, '');
let tableReady = false;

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
  `);
  tableReady = true;
}

function normalizePhone(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 10) return `+91${digits}`;
  if (digits.startsWith('91') && digits.length === 12) return `+${digits}`;
  return `+${digits}`;
}

async function sendViaTwilio({ channel, to, body }) {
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

async function sendViaWhatsAppCloud({ to, body }) {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId) return null;

  const res = await fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: to.replace(/^\+/, ''),
      type: 'text',
      text: { body }
    })
  });
  const data = await res.json();
  return { provider: 'meta-whatsapp-cloud', ok: res.ok, data };
}

async function dispatchChannel({ orderId, userId, phone, channel, eventType, message, trackingUrl }) {
  await ensureNotificationTable();

  let status = 'SENT_SANDBOX';
  let providerResponse = { mode: 'sandbox', note: 'Logged & ready for live SMS/WhatsApp credentials' };

  try {
    if (channel === 'WHATSAPP') {
      const waCloud = await sendViaWhatsAppCloud({ to: phone, body: message });
      const twilioWa = waCloud ? null : await sendViaTwilio({ channel: 'WHATSAPP', to: phone, body: message });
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

  switch (eventType) {
    case 'ORDER_CONFIRMED':
      return `Hi ${name}, your NR Fish Market order ${orderRef} (₹${order.amount}${order.delivery_slot ? `, Slot: ${order.delivery_slot}` : ''}) is confirmed! Track live here: ${trackingUrl}`;
    case 'ORDER_SHIPPED':
      return `Hi ${name}, great news! Your fresh catch order ${orderRef} is shipped & out for delivery${extra.partnerName ? ` with ${extra.partnerName}` : ''}${extra.vehicleNo ? ` (${extra.vehicleNo})` : ''}. Track live: ${trackingUrl}`;
    case 'REACHED_LOCATION':
      return `Hi ${name}, your NR Fish Market rider${extra.partnerName ? ` (${extra.partnerName})` : ''} has reached your delivery location for order ${orderRef}. ${extra.partnerPhone ? `Call: ${extra.partnerPhone}. ` : ''}Track: ${trackingUrl}`;
    case 'DELIVERY_OTP':
      return `Your NR Fish Market delivery OTP for order ${orderRef} is ${extra.otp}. Share this code with the rider after inspecting your fresh catch!`;
    case 'ORDER_DELIVERED':
      return `Your NR Fish Market order ${orderRef} has been delivered fresh! Thank you for ordering with us. View summary: ${trackingUrl}`;
    case 'POST_DELIVERY_FEEDBACK':
      return `Hi ${name}, we hope you enjoyed cooking your fresh catch from order ${orderRef}! We'd love your quick feedback: ${CLIENT_BASE_URL}/contact-us`;
    default:
      return `NR Fish Market update for order ${orderRef}: ${trackingUrl}`;
  }
}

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

export function schedulePostDeliveryFeedback({ orderId, delayMs }) {
  const effectiveDelay = Number.isFinite(delayMs)
    ? delayMs
    : Number(process.env.FEEDBACK_DELAY_MS || 20000); // 20s default delay after delivery; configurable via FEEDBACK_DELAY_MS

  const timer = setTimeout(() => {
    notifyCustomerOrderEvent({ orderId, eventType: 'POST_DELIVERY_FEEDBACK' }).catch(() => {});
  }, effectiveDelay);

  if (typeof timer.unref === 'function') timer.unref();
}

export async function getOrderNotificationLogs(orderId) {
  await ensureNotificationTable();
  const result = await pool.query(
    `SELECT id, order_id, phone, channel, event_type, message, tracking_url, status, created_at
     FROM notifications_log
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId]
  );
  return result.rows;
}
