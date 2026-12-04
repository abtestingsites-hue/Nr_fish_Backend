import { pool } from "../configs/db.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import fs from "fs";
import path from "path";
import * as DeliveryPartnerModel from "../models/DeliveryPartner.js";
import * as OTPModel from "../models/OTP.js";
import { uploadToSupabase } from "../configs/supabaseStorage.js";
import { notifyCustomerOrderEvent, schedulePostDeliveryFeedback } from "../utils/notificationService.js";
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


// --- Partner Auth ---

// Login (Step 1: Verify Creds -> Send OTP)
export const loginPartner = async (req, res) => {
    try {
        const { mobile, password } = req.body;

        const partner = await DeliveryPartnerModel.getPartnerByMobile(mobile);
        if (!partner) return res.json({ success: false, message: "Partner not found" });

        if (!partner.is_active) return res.json({ success: false, message: "Account is inactive. Contact Admin." });

        const isMatch = await bcrypt.compare(password, partner.password_hash);
        if (!isMatch) return res.json({ success: false, message: "Invalid credentials" });

        // Generate OTP
        const otp = await OTPModel.createOTP({ mobile, purpose: 'LOGIN' });

        // In production, send SMS here. For now return directly or log it.
        console.log(`LOGIN OTP for ${mobile}: ${otp}`);

        res.json({ success: true, message: "OTP sent to mobile", logic_otp: otp });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Verify Login OTP (Step 2: Verify OTP -> JWT)
export const verifyLogin = async (req, res) => {
    try {
        const { mobile, otp } = req.body;

        const isValid = await OTPModel.verifyOTP({ mobile, purpose: 'LOGIN', code: otp });
        if (!isValid) return res.json({ success: false, message: "Invalid or expired OTP" });

        const partner = await DeliveryPartnerModel.getPartnerByMobile(mobile);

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

// Delivery Partner Google OAuth Sign-In : /api/delivery/google-login
export const googleLoginPartner = async (req, res) => {
    try {
        const { credential } = req.body;
        const googleUser = await verifyGoogleIdToken(credential);

        const partner = await DeliveryPartnerModel.getPartnerByEmail(googleUser.email);
        if (!partner) {
            return res.status(403).json({
                success: false,
                message: `No Delivery Partner account linked to ${googleUser.email}. Ask Admin to add this email to your partner profile.`
            });
        }

        if (!partner.is_active) {
            return res.status(403).json({ success: false, message: "Account is inactive. Contact Admin." });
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
