import { pool } from "../configs/db.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import fs from "fs";
import path from "path";
import * as DeliveryPartnerModel from "../models/DeliveryPartner.js";
import * as OTPModel from "../models/OTP.js";
import { uploadToSupabase } from "../configs/supabaseStorage.js";
import { notifyCustomerOrderEvent, schedulePostDeliveryFeedback, sendCustomerLoginOtpSms } from "../utils/notificationService.js";
import { sendCustomerLoginOtpEmail } from "../utils/sendEmail.js";
import { verifyGoogleIdToken } from "../utils/googleAuth.js";

let deliveryColsReady = false;
async function ensureDeliveryVideoCols() {
    if (deliveryColsReady) return;
    await pool.query(`
        ALTER TABLE orders
        ADD COLUMN IF NOT EXISTS delivery_video_url TEXT,
        ADD COLUMN IF NOT EXISTS delivery_video_verified BOOLEAN DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS delivery_video_uploaded_at TIMESTAMPTZ;
    `);
    deliveryColsReady = true;
}

// --- Admin Actions ---

// Add a new Delivery Partner
export const addPartner = async (req, res) => {
    try {
        const { name, email, mobile, password, vehicle_no, license_no, proof_doc_url, photo_url } = req.body;

        // Check if exists
        const existing = await DeliveryPartnerModel.getPartnerByMobile(mobile);
        if (existing) {
            return res.json({ success: false, message: "Partner with this mobile already exists" });
        }

        const salt = await bcrypt.genSalt(10);
        const password_hash = await bcrypt.hash(password, salt);

        const newPartner = await DeliveryPartnerModel.createPartner({
            name, email, mobile, password_hash, vehicle_no, license_no, proof_doc_url, photo_url
        });

        res.json({ success: true, message: "Partner added successfully", partner: newPartner });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Get All Partners
export const getPartners = async (req, res) => {
    try {
        const partners = await DeliveryPartnerModel.getAllPartners();
        res.json({ success: true, partners });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Toggle Active Status
export const togglePartnerStatus = async (req, res) => {
    try {
        const { id, is_active, is_verified } = req.body;
        const partner = await DeliveryPartnerModel.updatePartnerStatus(id, { is_active, is_verified });
        res.json({ success: true, message: "Status updated", partner });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Delete Partner
export const deletePartner = async (req, res) => {
    try {
        const { id } = req.params;
        const deletedPartner = await DeliveryPartnerModel.deletePartner(id);

        if (!deletedPartner) {
            return res.json({ success: false, message: "Partner not found" });
        }

        res.json({ success: true, message: "Partner deleted successfully" });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Update Partner Details
export const updatePartnerDetails = async (req, res) => {
    try {
        const { id, name, email, mobile, vehicle_no, license_no, photo_url, proof_doc_url } = req.body;

        const updatedPartner = await DeliveryPartnerModel.updatePartner(id, {
            name, email, mobile, vehicle_no, license_no, photo_url, proof_doc_url
        });

        if (!updatedPartner) {
            return res.json({ success: false, message: "Partner not found" });
        }

        res.json({ success: true, message: "Partner updated successfully", partner: updatedPartner });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Assign Order
export const assignOrder = async (req, res) => {
    try {
        const { orderId, deliveryPartnerId } = req.body;

        const partner = await DeliveryPartnerModel.getPartnerById(deliveryPartnerId);
        if (!partner) return res.json({ success: false, message: "Partner not found" });

        // Update Order with allowed delivery_status ('ASSIGNED') and populate live rider details
        const query = `
            UPDATE orders 
            SET delivery_partner_id = $1,
                status = 'Out for Delivery',
                delivery_status = 'ASSIGNED',
                delivery_agent_name = $2,
                delivery_agent_phone = $3,
                delivery_vehicle_no = $4,
                delivery_live_status = 'Assigned to delivery partner',
                updated_at = NOW()
            WHERE id = $5 RETURNING *
        `;
        const result = await pool.query(query, [
            deliveryPartnerId,
            partner.name,
            partner.mobile,
            partner.vehicle_no || null,
            orderId
        ]);

        if (result.rowCount === 0) return res.json({ success: false, message: "Order not found" });

        // Increment stats
        await DeliveryPartnerModel.updatePartnerStats(deliveryPartnerId, { order_assigned: true });

        notifyCustomerOrderEvent({
            orderId,
            eventType: 'ORDER_SHIPPED',
            extra: { partnerName: partner.name, vehicleNo: partner.vehicle_no }
        }).catch(() => {});

        res.json({ success: true, message: "Order assigned successfully", order: result.rows[0] });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// --- Helper: Upload partner photo / driver license reliably (Supabase + local static fallback) ---
async function savePartnerDocument(file, req, prefix) {
    if (!file) return '';
    const ext = path.extname(file.originalname || file.path || '.jpg') || '.jpg';
    let uploadPath = file.path;
    if (!path.extname(uploadPath)) {
        const renamed = `${uploadPath}${ext}`;
        try {
            fs.renameSync(uploadPath, renamed);
            uploadPath = renamed;
        } catch {}
    }

    try {
        return await uploadToSupabase(uploadPath, 'delivery-partners');
    } catch {
        const destDir = path.join(process.cwd(), 'uploads', 'delivery-partners');
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        const destName = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`;
        const destPath = path.join(destDir, destName);
        if (fs.existsSync(uploadPath)) {
            fs.copyFileSync(uploadPath, destPath);
            try { fs.unlinkSync(uploadPath); } catch {}
        }
        const hostBase = `${req.protocol}://${req.get('host')}`;
        return `${hostBase}/uploads/delivery-partners/${destName}`;
    }
}

const normalizeMobileDigits = (val = '') => {
    const digits = String(val).replace(/\D/g, '');
    return digits.length > 10 ? digits.slice(-10) : digits;
};

// --- Partner Auth ---

// Login (Step 1: Verify Creds (Mobile OR Email) -> Send OTP)
export const loginPartner = async (req, res) => {
    try {
        const rawIdentifier = String(req.body.mobile ?? req.body.identifier ?? '').trim();
        const { password } = req.body;

        if (!rawIdentifier || !password) {
            return res.json({ success: false, message: "Mobile/email and password are required" });
        }

        const isEmail = rawIdentifier.includes('@');
        const cleanMobile = isEmail ? '' : normalizeMobileDigits(rawIdentifier);
        const partner = isEmail
            ? await DeliveryPartnerModel.getPartnerByEmail(rawIdentifier)
            : await DeliveryPartnerModel.getPartnerByMobile(cleanMobile || rawIdentifier);

        if (!partner) return res.json({ success: false, message: "No partner account found. Click Create New Account to register." });

        if (!partner.is_active) return res.json({ success: false, message: "Account is inactive. Contact Admin." });

        const isMatch = await bcrypt.compare(password, partner.password_hash);
        if (!isMatch) return res.json({ success: false, message: "Invalid credentials" });

        // If created via mail ID and profile docs aren't complete yet, require profile completion first
        if (!DeliveryPartnerModel.isPartnerProfileComplete(partner)) {
            const onboardingToken = jwt.sign(
                {
                    email: partner.email || '',
                    name: partner.name,
                    partnerId: partner.id,
                    purpose: 'DELIVERY_ONBOARDING',
                },
                process.env.JWT_SECRET,
                { expiresIn: '30m' }
            );
            return res.json({
                success: true,
                requiresProfileCompletion: true,
                onboardingToken,
                partnerProfile: {
                    name: partner.name,
                    email: partner.email || '',
                    mobile: partner.mobile || '',
                    vehicle_no: partner.vehicle_no || '',
                    vehicle_type: partner.vehicle_type || 'Bike / Scooter',
                    license_no: partner.license_no || '',
                },
                message: "Please complete your partner profile (upload photo and driver's license) first."
            });
        }

        // Generate OTP and dispatch to Email (if signed in via email) or Mobile (if signed in via mobile)
        if (isEmail && partner.email) {
            const otp = await OTPModel.createOTP({ email: partner.email, channel: 'email', purpose: 'LOGIN' });
            const delivery = await sendCustomerLoginOtpEmail({ email: partner.email, name: partner.name, otp });
            const isProdHost = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
            if (delivery?.sentVia === 'console-dev' && isProdHost) {
                return res.status(503).json({
                    success: false,
                    message: "Email OTP sender is not configured on server (missing EMAIL_USER/EMAIL_PASS or RESEND_API_KEY). Sign in with Google or Mobile Number."
                });
            }
            return res.json({
                success: true,
                channel: 'email',
                identifier: partner.email,
                message: `OTP sent to ${partner.email}`
            });
        }

        const otpMobile = partner.mobile || cleanMobile;
        const otp = await OTPModel.createOTP({ mobile: otpMobile, channel: 'mobile', purpose: 'LOGIN' });
        await sendCustomerLoginOtpSms({ mobile: otpMobile, userId: partner.id, name: partner.name, otp }).catch(() => {});

        res.json({
            success: true,
            channel: 'mobile',
            identifier: otpMobile,
            message: `OTP sent to ${otpMobile}`,
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Verify Login OTP (Step 2: Verify OTP (Email OR Mobile) -> JWT)
export const verifyLogin = async (req, res) => {
    try {
        const rawIdentifier = String(req.body.identifier ?? req.body.mobile ?? '').trim();
        const { otp } = req.body;

        const isEmail = rawIdentifier.includes('@');
        const cleanMobile = isEmail ? '' : normalizeMobileDigits(rawIdentifier);

        const isValid = await OTPModel.verifyOTP({
            email: isEmail ? rawIdentifier : null,
            mobile: cleanMobile || null,
            purpose: 'LOGIN',
            code: otp
        });
        if (!isValid) return res.json({ success: false, message: "Invalid or expired OTP" });

        const partner = isEmail
            ? await DeliveryPartnerModel.getPartnerByEmail(rawIdentifier)
            : await DeliveryPartnerModel.getPartnerByMobile(cleanMobile || rawIdentifier);

        if (!partner) return res.json({ success: false, message: "Partner account not found" });

        const token = jwt.sign(
            { id: partner.id, role: 'DELIVERY_PARTNER' },
            process.env.JWT_SECRET,
            { expiresIn: '7d' }
        );

        res.json({ success: true, token, partner });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Delivery Partner Google OAuth Sign-In / Onboarding : /api/delivery/google-login
export const googleLoginPartner = async (req, res) => {
    try {
        const { credential } = req.body;
        const googleUser = await verifyGoogleIdToken(credential);

        const partner = await DeliveryPartnerModel.getPartnerByEmail(googleUser.email);

        if (partner && !partner.is_active) {
            return res.status(403).json({ success: false, message: "Account is inactive. Contact Admin." });
        }

        // If new Google user OR existing partner has NOT completed required profile (photo + driver's license)
        if (!partner || !DeliveryPartnerModel.isPartnerProfileComplete(partner)) {
            const onboardingToken = jwt.sign(
                {
                    email: googleUser.email,
                    name: partner?.name || googleUser.name,
                    partnerId: partner?.id || null,
                    purpose: 'DELIVERY_ONBOARDING',
                },
                process.env.JWT_SECRET,
                { expiresIn: '30m' }
            );

            return res.json({
                success: true,
                requiresProfileCompletion: true,
                onboardingToken,
                googleUser: {
                    name: partner?.name || googleUser.name,
                    email: googleUser.email,
                    picture: googleUser.picture || '',
                    mobile: partner?.mobile || '',
                    vehicle_no: partner?.vehicle_no || '',
                    vehicle_type: partner?.vehicle_type || 'Bike / Scooter',
                    license_no: partner?.license_no || '',
                },
                message: "Google Mail verified! Complete your partner profile (upload photo & driver's license) to continue."
            });
        }

        const token = jwt.sign(
            { id: partner.id, role: 'DELIVERY_PARTNER' },
            process.env.JWT_SECRET,
            { expiresIn: '7d' }
        );

        return res.json({ success: true, token, partner, message: "Signed in with Google" });
    } catch (error) {
        return res.status(401).json({ success: false, message: error.message || "Google sign-in failed" });
    }
};

// Delivery Partner Self-Registration / Complete Profile (supports Email Signup + Google Onboarding)
// POST /api/delivery/register (multipart/form-data: photo, licenseDoc)
export const registerPartner = async (req, res) => {
    try {
        await DeliveryPartnerModel.ensurePartnerEmailColumn();

        const {
            onboardingToken,
            name: rawName,
            email: rawEmail,
            mobile: rawMobile,
            password,
            vehicle_no,
            vehicle_type = 'Bike / Scooter',
            license_no,
        } = req.body;

        let verifiedEmail = String(rawEmail || '').trim().toLowerCase();
        let existingPartnerId = null;
        let isGoogleOnboarding = false;

        if (onboardingToken) {
            let decoded;
            try {
                decoded = jwt.verify(onboardingToken, process.env.JWT_SECRET);
            } catch {
                return res.status(401).json({ success: false, message: "Onboarding session expired. Please verify your Google account again." });
            }
            if (decoded.purpose !== 'DELIVERY_ONBOARDING') {
                return res.status(403).json({ success: false, message: "Invalid onboarding token." });
            }
            verifiedEmail = String(decoded.email || verifiedEmail).trim().toLowerCase();
            existingPartnerId = decoded.partnerId || null;
            isGoogleOnboarding = true;
        }

        const name = String(rawName || '').trim();
        const mobile = normalizeMobileDigits(rawMobile || '');
        const cleanVehicleNo = String(vehicle_no || '').trim().toUpperCase();
        const cleanLicenseNo = String(license_no || '').trim().toUpperCase();

        if (!name || !verifiedEmail || !verifiedEmail.includes('@')) {
            return res.status(400).json({ success: false, message: "Full Name and a valid Email ID are required." });
        }
        if (mobile.length !== 10) {
            return res.status(400).json({ success: false, message: "A valid 10-digit Mobile Number is required." });
        }
        if (!cleanVehicleNo || !cleanLicenseNo) {
            return res.status(400).json({ success: false, message: "Vehicle Number and Driving License Number are required." });
        }
        if (!isGoogleOnboarding && (!password || String(password).length < 6)) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters." });
        }

        const photoFile = req.files?.photo?.[0];
        const licenseFile = req.files?.licenseDoc?.[0];

        if (!photoFile) {
            return res.status(400).json({ success: false, message: "Please upload your Partner Profile Photo to complete your profile." });
        }
        if (!licenseFile) {
            return res.status(400).json({ success: false, message: "Please upload your Driver's License photo/document to complete your profile." });
        }

        const existingByEmail = await DeliveryPartnerModel.getPartnerByEmail(verifiedEmail);
        const existingByMobile = await DeliveryPartnerModel.getPartnerByMobile(mobile);

        if (!isGoogleOnboarding && existingByEmail) {
            return res.status(409).json({ success: false, message: "An account with this Email ID already exists. Please Sign In." });
        }
        if (existingByMobile && String(existingByMobile.id) !== String(existingPartnerId || existingByEmail?.id || '')) {
            return res.status(409).json({ success: false, message: "This Mobile Number is already registered with another Delivery Partner." });
        }

        const photoUrl = await savePartnerDocument(photoFile, req, 'partner_photo');
        const licenseUrl = await savePartnerDocument(licenseFile, req, 'driver_license');

        let partner;
        const targetId = existingPartnerId || existingByEmail?.id || null;

        if (targetId && isGoogleOnboarding) {
            const passwordHash = password && String(password).length >= 6
                ? await bcrypt.hash(String(password), 10)
                : undefined;
            partner = await DeliveryPartnerModel.updatePartner(targetId, {
                name,
                email: verifiedEmail,
                mobile,
                vehicle_no: cleanVehicleNo,
                vehicle_type,
                license_no: cleanLicenseNo,
                photo_url: photoUrl,
                proof_doc_url: licenseUrl,
                profile_completed: true,
                ...(passwordHash ? { password_hash: passwordHash } : {}),
            });
        } else {
            const rawSecret = isGoogleOnboarding
                ? `google_partner_${verifiedEmail}_${Date.now()}`
                : String(password);
            const passwordHash = await bcrypt.hash(rawSecret, 10);
            partner = await DeliveryPartnerModel.createPartner({
                name,
                email: verifiedEmail,
                mobile,
                password_hash: passwordHash,
                vehicle_no: cleanVehicleNo,
                vehicle_type,
                license_no: cleanLicenseNo,
                photo_url: photoUrl,
                proof_doc_url: licenseUrl,
                is_active: true,
                is_verified: false,
                profile_completed: true,
            });
        }

        // Require 6-digit Email Authentication OTP before issuing Delivery Partner JWT session
        const otp = await OTPModel.createOTP({ email: partner.email, channel: 'email', purpose: 'LOGIN' });
        const delivery = await sendCustomerLoginOtpEmail({
            email: partner.email,
            name: partner.name,
            otp,
        });
        const isProdHost = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
        if (delivery?.sentVia === 'console-dev' && isProdHost) {
            if (!targetId) {
                await DeliveryPartnerModel.deletePartner(partner.id).catch(() => {});
            }
            return res.status(503).json({
                success: false,
                message: "Email OTP sender is not configured on backend server (add EMAIL_USER & EMAIL_PASS or RESEND_API_KEY in Render Environment)."
            });
        }

        return res.json({
            success: true,
            requiresOtp: true,
            channel: 'email',
            identifier: partner.email,
            message: `Profile saved! Enter the 6-digit OTP sent to ${partner.email} to verify & sign in.`
        });
    } catch (error) {
        console.error("Partner Register Error:", error);
        return res.status(500).json({ success: false, message: error.message || "Failed to create delivery partner account" });
    }
};


// --- Partner Workflow ---

// Get Assigned Orders
export const getAssignedOrders = async (req, res) => {
    try {
        await ensureDeliveryVideoCols();
        const deliveryPartnerId = req.deliveryPartnerId || req.body?.deliveryPartnerId; // From middleware

        const query = `
            SELECT o.*, 
                   a.first_name, a.last_name, a.phone, a.address, a.city, a.pincode,
                   p.payment_method
            FROM orders o
            LEFT JOIN addresses a ON a.id::text = o.address
            LEFT JOIN LATERAL (
                SELECT payment_method FROM payments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
            ) p ON true
            WHERE o.delivery_partner_id = $1 AND o.status != 'Cancelled'
            ORDER BY o.created_at DESC
        `;
        const result = await pool.query(query, [deliveryPartnerId]);

        res.json({ success: true, orders: result.rows });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Update Partner Live GPS Location
export const updatePartnerLocation = async (req, res) => {
    try {
        const deliveryPartnerId = req.deliveryPartnerId || req.body?.deliveryPartnerId;
        const { latitude, longitude } = req.body;
        if (latitude == null || longitude == null) {
            return res.status(400).json({ success: false, message: "Latitude and longitude required" });
        }

        await pool.query(
            `UPDATE delivery_partners SET current_latitude = $1, current_longitude = $2, updated_at = NOW() WHERE id = $3`,
            [Number(latitude), Number(longitude), deliveryPartnerId]
        );

        res.json({ success: true, message: "GPS location updated" });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Upload & Verify 360-Degree 3-Second Parcel Video at Destination
export const uploadParcelVideo = async (req, res) => {
    try {
        await ensureDeliveryVideoCols();
        const deliveryPartnerId = req.deliveryPartnerId || req.body?.deliveryPartnerId;
        const { orderId, durationSec } = req.body;

        if (!orderId) {
            return res.status(400).json({ success: false, message: "orderId is required" });
        }
        if (!req.file) {
            return res.status(400).json({ success: false, message: "3-second 360° parcel video file is required" });
        }

        const dur = Number(durationSec || 3);
        if (dur < 2.5) {
            return res.status(400).json({ success: false, message: "Parcel 360° verification video must be at least 3 seconds long." });
        }

        const existing = await pool.query(
            `SELECT id FROM orders WHERE id = $1 AND delivery_partner_id = $2`,
            [orderId, deliveryPartnerId]
        );
        if (existing.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Order not found or not assigned to you" });
        }

        let videoUrl = '';
        try {
            videoUrl = await uploadToSupabase(req.file.path, 'parcel-videos');
        } catch (supaErr) {
            // Reliable local static fallback if Supabase 'images' bucket restricts video MIME types
            const videoDir = path.join(process.cwd(), 'uploads', 'parcel-videos');
            if (!fs.existsSync(videoDir)) fs.mkdirSync(videoDir, { recursive: true });
            const ext = path.extname(req.file.originalname || req.file.path || '.webm') || '.webm';
            const destName = `order_${orderId}_${Date.now()}${ext}`;
            const destPath = path.join(videoDir, destName);
            if (fs.existsSync(req.file.path)) {
                fs.copyFileSync(req.file.path, destPath);
                try { fs.unlinkSync(req.file.path); } catch {}
            }
            const hostBase = `${req.protocol}://${req.get('host')}`;
            videoUrl = `${hostBase}/uploads/parcel-videos/${destName}`;
        }

        const result = await pool.query(
            `UPDATE orders
             SET delivery_video_url = $1,
                 delivery_video_verified = TRUE,
                 delivery_video_uploaded_at = NOW(),
                 updated_at = NOW()
             WHERE id = $2
             RETURNING *`,
            [videoUrl, orderId]
        );

        res.json({
            success: true,
            message: "360° parcel verification video uploaded & verified!",
            videoUrl,
            order: result.rows[0]
        });
    } catch (error) {
        console.error('Upload Parcel Video Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Update Order Status (Partner)
export const updateDeliveryStatus = async (req, res) => {
    try {
        const deliveryPartnerId = req.deliveryPartnerId || req.body?.deliveryPartnerId;
        const { orderId, status } = req.body;
        // Valid statuses: 'ACCEPTED', 'ON_THE_WAY', 'REACHED_DESTINATION', 'PAYMENT_COLLECTED'

        const order = await pool.query(`SELECT * FROM orders WHERE id = $1 AND delivery_partner_id = $2`, [orderId, deliveryPartnerId]);

        if (order.rows.length === 0) return res.json({ success: false, message: "Order not found or not assigned to you" });

        let mainStatus = 'Out for Delivery';
        let dbDeliveryStatus = status;

        if (status === 'ACCEPTED') {
            mainStatus = 'Out for Delivery';
            dbDeliveryStatus = 'SHIPPED';
        } else if (status === 'ON_THE_WAY') {
            mainStatus = 'Out for Delivery';
            dbDeliveryStatus = 'ON_THE_WAY';
        } else if (status === 'REACHED_DESTINATION') {
            mainStatus = 'Destination Reached';
            dbDeliveryStatus = 'DESTINATION_REACHED';
        } else if (status === 'PAYMENT_COLLECTED') {
            mainStatus = 'Payment Verification';
            dbDeliveryStatus = 'WAITING_FOR_CUSTOMER';
        }

        await pool.query(
            `UPDATE orders SET delivery_status = $1, status = $2, delivery_live_status = $3, updated_at = NOW() WHERE id = $4`,
            [dbDeliveryStatus, mainStatus, status.replace(/_/g, ' '), orderId]
        );

        if (status === 'ACCEPTED' || status === 'ON_THE_WAY') {
            notifyCustomerOrderEvent({ orderId, eventType: 'ORDER_SHIPPED' }).catch(() => {});
        } else if (status === 'REACHED_DESTINATION') {
            notifyCustomerOrderEvent({ orderId, eventType: 'REACHED_LOCATION' }).catch(() => {});
        }

        res.json({ success: true, message: "Status updated" });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Send Delivery OTP (To Customer)
export const sendDeliveryOTP = async (req, res) => {
    try {
        await ensureDeliveryVideoCols();
        const { orderId } = req.body;

        // Get customer mobile & video verification status
        const orderRes = await pool.query(`
            SELECT o.delivery_video_verified, o.delivery_video_url, a.phone FROM orders o
            JOIN addresses a ON a.id::text = o.address
            WHERE o.id = $1
        `, [orderId]);

        if (orderRes.rows.length === 0) return res.json({ success: false, message: "Order/Customer not found" });

        const { delivery_video_verified, delivery_video_url, phone: customerMobile } = orderRes.rows[0];
        if (!delivery_video_verified || !delivery_video_url) {
            return res.status(400).json({
                success: false,
                message: "Please record & verify the 360° 3-second parcel inspection video before sending OTP."
            });
        }

        const otp = await OTPModel.createOTP({ mobile: customerMobile, purpose: 'DELIVERY', order_id: orderId });

        // Dispatch OTP on both SMS & WhatsApp
        notifyCustomerOrderEvent({ orderId, eventType: 'DELIVERY_OTP', extra: { otp, phone: customerMobile } }).catch(() => {});

        res.json({ success: true, message: "OTP sent via SMS & WhatsApp", delivery_otp: otp });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Verify Delivery & Complete
export const completeDelivery = async (req, res) => {
    try {
        await ensureDeliveryVideoCols();
        const deliveryPartnerId = req.deliveryPartnerId || req.body?.deliveryPartnerId;
        const { orderId, otp } = req.body;

        // Get customer mobile, video verification, and payment info
        const orderRes = await pool.query(`
            SELECT a.phone, o.payment_type, o.is_paid, o.delivery_status, o.delivery_video_verified, o.delivery_video_url
            FROM orders o
            JOIN addresses a ON a.id::text = o.address
            WHERE o.id = $1 AND o.delivery_partner_id = $2
        `, [orderId, deliveryPartnerId]);

        if (orderRes.rows.length === 0) return res.json({ success: false, message: "Order invalid" });

        const order = orderRes.rows[0];
        const customerMobile = order.phone;

        // Enforce 360° 3-second parcel verification video before delivery completion
        if (!order.delivery_video_verified || !order.delivery_video_url) {
            return res.status(400).json({
                success: false,
                message: "360° 3-second parcel inspection video must be uploaded and verified first."
            });
        }

        // Strict COD Check
        if (order.payment_type === 'COD' && !order.is_paid && !['PAYMENT_COLLECTED', 'WAITING_FOR_CUSTOMER'].includes(order.delivery_status)) {
            return res.json({ success: false, message: "Payment must be collected before delivery." });
        }

        // Verify OTP
        const isValid = await OTPModel.verifyOTP({ mobile: customerMobile, purpose: 'DELIVERY', order_id: orderId, code: otp });

        if (!isValid) return res.json({ success: false, message: "Invalid OTP" });

        // Update Order to Delivered
        await pool.query(`
            UPDATE orders 
            SET status = 'Delivered', 
                delivery_status = 'DELIVERED', 
                delivery_live_status = 'Delivered',
                is_delivered = TRUE, 
                delivered_at = NOW(), 
                delivery_otp_verified = TRUE,
                is_paid = TRUE,
                updated_at = NOW()
            WHERE id = $1
        `, [orderId]);

        // Update Partner Stats
        await DeliveryPartnerModel.updatePartnerStats(deliveryPartnerId, { order_delivered: true });

        // Send Delivered SMS/WhatsApp + schedule delayed post-delivery feedback
        notifyCustomerOrderEvent({ orderId, eventType: 'ORDER_DELIVERED' }).catch(() => {});
        schedulePostDeliveryFeedback({ orderId });

        res.json({ success: true, message: "Order Delivered Successfully!" });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
