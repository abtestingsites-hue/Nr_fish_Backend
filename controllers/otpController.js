import { pool } from '../configs/db.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createOTP, verifyOTP } from '../models/OTP.js';
import { sendCustomerLoginOtpEmail } from '../utils/sendEmail.js';
import { getAuthCookieOptions } from '../utils/authToken.js';
import { notifyCustomerOrderEvent, sendCustomerLoginOtpSms } from '../utils/notificationService.js';

// --- Helper Functions ---
const generateOTP = () => {
    return Math.floor(100000 + Math.random() * 900000).toString(); // 6-digit OTP
};

const sendSMS = async (mobile, message) => {
    console.log(`[SMS MOCK] To: ${mobile} | Message: ${message}`);
};

const normalizeMobile = (val = '') => {
    const digits = String(val).replace(/\D/g, '');
    return digits.length > 10 ? digits.slice(-10) : digits;
};

export const maskEmail = (email = '') => {
    const [local, domain] = String(email).split('@');
    if (!local || !domain) return email;
    const visible = local.slice(0, Math.min(2, local.length));
    return `${visible}${'*'.repeat(Math.max(2, local.length - visible.length))}@${domain}`;
};

export const maskMobile = (mobile = '') => {
    const clean = normalizeMobile(mobile);
    if (clean.length < 4) return clean;
    return `${'*'.repeat(clean.length - 4)}${clean.slice(-4)}`;
};

// --- Shared Customer Login OTP Dispatcher (Email OR Mobile) ---
export const dispatchCustomerLoginOtp = async ({ user, preferEmail }) => {
    if (preferEmail) {
        if (!user.email) {
            throw new Error("No email address linked to this account.");
        }
        const otp = await createOTP({
            email: user.email,
            channel: 'email',
            purpose: 'LOGIN',
        });
        const delivery = await sendCustomerLoginOtpEmail({
            email: user.email,
            name: user.name,
            otp,
        });
        const isProdHost = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
        if (delivery?.sentVia === 'console-dev' && isProdHost) {
            throw new Error(
                "Email OTP sender is not configured on the backend server (missing EMAIL_USER / EMAIL_PASS or RESEND_API_KEY). Please sign in with Google or Mobile Number."
            );
        }
        return {
            channel: 'email',
            identifier: user.email,
            destination: maskEmail(user.email),
            message: `Authentication OTP sent to your email (${maskEmail(user.email)}).`,
        };
    }

    const cleanMobile = normalizeMobile(user.mobile || '');
    if (cleanMobile.length !== 10) {
        throw new Error("No valid 10-digit mobile number linked to this account.");
    }
    const otp = await createOTP({
        mobile: cleanMobile,
        channel: 'mobile',
        purpose: 'LOGIN',
    });
    await sendCustomerLoginOtpSms({
        mobile: cleanMobile,
        userId: user.id,
        name: user.name,
        otp,
    });
    return {
        channel: 'mobile',
        identifier: cleanMobile,
        destination: maskMobile(cleanMobile),
        message: `Authentication OTP sent to your mobile number (${maskMobile(cleanMobile)}).`,
    };
};

// --- Login OTP Logic ---

// 1. Send / Resend Login OTP (Auto-detects Email vs Mobile)
export const sendLoginOTP = async (req, res) => {
    try {
        const rawIdentifier = String(req.body.identifier ?? req.body.email ?? req.body.mobile ?? '').trim();

        if (!rawIdentifier) {
            return res.status(400).json({ success: false, message: "Email or mobile number is required" });
        }

        const isEmail = rawIdentifier.includes('@');
        let userResult;

        if (isEmail) {
            userResult = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [rawIdentifier]);
        } else {
            const cleanMobile = normalizeMobile(rawIdentifier);
            if (cleanMobile.length !== 10) {
                return res.status(400).json({ success: false, message: "Please enter a valid 10-digit mobile number or email ID" });
            }
            userResult = await pool.query('SELECT * FROM users WHERE mobile = $1 LIMIT 1', [cleanMobile]);
        }

        if (userResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: "No account found with this email or mobile number." });
        }

        const user = userResult.rows[0];
        const dispatchInfo = await dispatchCustomerLoginOtp({ user, preferEmail: isEmail });

        return res.json({
            success: true,
            ...dispatchInfo,
        });

    } catch (error) {
        console.error("Error sending OTP:", error);
        return res.status(500).json({ success: false, message: error.message || "Failed to send OTP" });
    }
};


// 2. Verify Login OTP (Auto-detects Email vs Mobile)
export const verifyLoginOTP = async (req, res) => {
    try {
        const rawIdentifier = String(req.body.identifier ?? req.body.email ?? req.body.mobile ?? '').trim();
        const otp = String(req.body.otp ?? '').trim();

        if (!rawIdentifier || !otp) {
            return res.status(400).json({ success: false, message: "Email/mobile and OTP are required" });
        }

        const isEmail = rawIdentifier.includes('@');
        const cleanMobile = isEmail ? null : normalizeMobile(rawIdentifier);

        if (!isEmail && cleanMobile.length !== 10) {
            return res.status(400).json({ success: false, message: "Invalid mobile number" });
        }

        const isValid = await verifyOTP({
            email: isEmail ? rawIdentifier : null,
            mobile: cleanMobile,
            purpose: 'LOGIN',
            code: otp,
        });

        if (!isValid) {
            return res.status(400).json({ success: false, message: "Invalid or expired OTP" });
        }

        // Login successful -> Fetch user & generate JWT cookie
        const userResult = isEmail
            ? await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [rawIdentifier])
            : await pool.query('SELECT * FROM users WHERE mobile = $1 LIMIT 1', [cleanMobile]);

        if (userResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Account not found" });
        }

        const user = userResult.rows[0];

        const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET, {
            expiresIn: '7d',
        });

        res.cookie('token', token, getAuthCookieOptions());

        return res.json({
            success: true,
            message: "Login successful",
            token,
            user: { id: user.id, name: user.name, email: user.email, mobile: user.mobile }
        });

    } catch (error) {
        console.error("Error verifying OTP:", error);
        return res.status(500).json({ success: false, message: "Verification failed" });
    }
};


// --- Delivery OTP Logic ---

// 3. Send Delivery OTP (Triggered by Admin/System)
export const sendDeliveryOTP = async (req, res) => {
    try {
        const { orderId } = req.body; // Can be triggered manually or via status update hook

        if (!orderId) {
            return res.status(400).json({ success: false, message: "Order ID is required" });
        }

        // Fetch Order details to get mobile number
        const orderResult = await pool.query(
            `SELECT o.id, u.mobile as user_mobile, a.phone as address_phone, o.status 
             FROM orders o 
             LEFT JOIN users u ON o.user_id = u.id 
             LEFT JOIN addresses a ON o.address = a.id::varchar
             WHERE o.id = $1`,
            [orderId]
        );

        if (orderResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Order not found" });
        }

        const order = orderResult.rows[0];
        // Prefer shipping address phone, fallback to user registered mobile
        const mobile = order.address_phone || order.user_mobile;

        if (!mobile) {
            return res.status(400).json({ success: false, message: "No mobile number found for this order" });
        }

        const otp = generateOTP();
        const otpHash = await bcrypt.hash(otp, 10);
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes expiry for delivery

        await pool.query(
            `INSERT INTO otps (mobile, otp_hash, purpose, order_id, expires_at) VALUES ($1, $2, 'DELIVERY', $3, $4)`,
            [mobile, otpHash, orderId, expiresAt]
        );

        // Send OTP via SMS & WhatsApp
        await sendSMS(mobile, `Your Delivery Confirmation OTP for Order #${orderId} is ${otp}. Please share this with the delivery agent.`);
        notifyCustomerOrderEvent({ orderId, eventType: 'DELIVERY_OTP', extra: { otp, phone: mobile } }).catch(() => {});

        res.json({ success: true, message: "Delivery OTP sent to customer via SMS & WhatsApp" });

    } catch (error) {
        console.error("Error sending Delivery OTP:", error);
        res.status(500).json({ success: false, message: "Failed to send Delivery OTP" });
    }
};
