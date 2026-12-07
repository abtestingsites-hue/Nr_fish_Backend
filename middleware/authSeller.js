import jwt from "jsonwebtoken";
import { isAuthorizedAdminEmail } from "../utils/googleAuth.js";
import { extractBearerToken } from "../utils/authToken.js";

async function authSeller(req, res, next) {
    const sellerToken =
        req.cookies?.sellerToken ||
        req.headers?.['x-seller-token'] ||
        extractBearerToken(req);

    if (!sellerToken) {
        return res.json({ success: false, message: 'Not Authorized' });
    }

    try {
        const tokenDecoded = jwt.verify(sellerToken, process.env.JWT_SECRET);
        if (isAuthorizedAdminEmail(tokenDecoded.email)) {
            next();
        } else {
            return res.json({ success: false, message: 'Not Authorized' });
        }
    } catch (error) {
        res.json({ success: false, message: error.message });
    }
}

export async function authBilling(req, res, next) {
    const token =
        req.cookies?.billingToken ||
        req.headers?.['x-billing-token'] ||
        req.cookies?.sellerToken ||
        req.headers?.['x-seller-token'] ||
        extractBearerToken(req);

    if (!token) {
        return res.json({ success: false, message: 'Not Authorized' });
    }

    try {
        const tokenDecoded = jwt.verify(token, process.env.JWT_SECRET);
        if (tokenDecoded.role === 'BILLING' || isAuthorizedAdminEmail(tokenDecoded.email)) {
            next();
        } else {
            return res.json({ success: false, message: 'Not Authorized' });
        }
    } catch (error) {
        res.json({ success: false, message: error.message });
    }
}

export default authSeller;