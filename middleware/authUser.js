import jwt from "jsonwebtoken";
import { extractBearerToken } from "../utils/authToken.js";

async function authUser(req, res, next) {
    const token = req.cookies?.token || extractBearerToken(req);

    if (!token) {
      return res.status(401).json({ success: false, message: 'Not Authorized' });
    }

    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (decoded?.id) {
        req.userId = decoded.id;
        next();
      } else {
        return res.status(401).json({ success: false, message: 'Not Authorized' });
      }
    } catch (error) {
      return res.status(401).json({ success: false, message: error.message });
    }
  }

  export default authUser;