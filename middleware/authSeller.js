import jwt from "jsonwebtoken";
import { isAuthorizedAdminEmail } from "../utils/googleAuth.js";

async function authSeller(req, res, next) {
    const { sellerToken } = req.cookies;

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
    const { billingToken, sellerToken } = req.cookies;
    const token = billingToken || sellerToken;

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