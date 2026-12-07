import jwt from 'jsonwebtoken';

const authDelivery = async (req, res, next) => {
    try {
        const { token } = req.headers;

        if (!token) {
            return res.status(401).json({ success: false, message: "Not Authorized. Login Again." });
        }

        const token_decode = jwt.verify(token, process.env.JWT_SECRET);

        if (token_decode.role !== 'DELIVERY_PARTNER') {
            return res.status(403).json({ success: false, message: "Not Authorized. Delivery Partners Only." });
        }

        req.deliveryPartnerId = token_decode.id;
        req.body = req.body || {};
        req.body.deliveryPartnerId = token_decode.id;
        next();

    } catch (error) {
        console.log(error);
        res.status(401).json({ success: false, message: error.message });
    }
};

export default authDelivery;
