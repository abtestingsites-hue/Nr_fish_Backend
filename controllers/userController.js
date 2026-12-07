import { pool } from "../configs/db.js"
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { verifyGoogleIdToken } from "../utils/googleAuth.js";
import { dispatchCustomerLoginOtp } from "./otpController.js";

let userPolicyColsReady = false;
async function ensureUserPolicyColumns() {
  if (userPolicyColsReady) return;
  await pool.query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS accepted_terms BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS accepted_terms_at TIMESTAMPTZ;
  `);
  userPolicyColsReady = true;
}

export async function register(req, res) {
  try {
    await ensureUserPolicyColumns();
    const { name, email, mobile, password, acceptedPolicies } = req.body;

    if (!name || !email || !mobile || !password) {
      return res.json({ success: false, message: "Missing Details" });
    }

    if (acceptedPolicies !== true) {
      return res.status(400).json({
        success: false,
        message: "You must read and accept all Terms, Cancellation Policy, and Customer Obligations to create an account."
      });
    }

    // Check if user already exists (Email OR Mobile)
    const existingUser = await pool.query(
      "SELECT * FROM users WHERE email = $1 OR mobile = $2",
      [email, mobile]
    );

    if (existingUser.rows.length > 0) {
      const user = existingUser.rows[0];
      if (user.email === email) {
        return res.json({ success: false, message: "Account already exists with this Email ID. Please login." });
      }
      if (user.mobile === mobile) {
        return res.json({ success: false, message: "Account already exists with this Mobile Number. Please login." });
      }
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Insert user into database with policy acceptance timestamp
    const newUser = await pool.query(
      "INSERT INTO users (name, email, mobile, password, accepted_terms, accepted_terms_at) VALUES ($1, $2, $3, $4, TRUE, NOW()) RETURNING id, name, email, mobile, accepted_terms, accepted_terms_at",
      [name, email, mobile, hashedPassword]
    );

    const user = newUser.rows[0];

    // Create JWT token
    const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET, {
      expiresIn: "7d",
    });

    // Set cookie
    res.cookie("token", token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "strict",
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    });

    return res.json({
      success: true, message: "Registered successfully",
      user: { email: user.email, name: user.name, mobile: user.mobile },
    });
  } catch (error) {
    console.error(error.message);
    res.json({ success: false, message: error.message });
  }
}

export async function login(req, res) {
  try {
    const rawIdentifier = String(req.body.email ?? req.body.identifier ?? '').trim(); // Can contain Email OR Mobile
    const { password } = req.body;

    if (!rawIdentifier || !password) {
      return res.json({ success: false, message: 'Missing email/mobile or password' });
    }

    // Determine if input is Email or Mobile
    const isEmail = rawIdentifier.includes('@');

    let query = '';
    let values = [];

    if (isEmail) {
      query = 'SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1';
      values = [rawIdentifier];
    } else {
      const digits = rawIdentifier.replace(/\D/g, '');
      const cleanMobile = digits.length > 10 ? digits.slice(-10) : digits;
      query = 'SELECT * FROM users WHERE mobile = $1 LIMIT 1';
      values = [cleanMobile || rawIdentifier];
    }

    // Check if user exists
    const result = await pool.query(query, values);

    if (result.rows.length === 0) {
      return res.json({ success: false, message: 'No account found. Please register.' });
    }

    const user = result.rows[0];

    if (!user.password) {
      return res.json({
        success: false,
        message: 'This account uses Google Sign-In. Please click "Sign in with Google" above.',
      });
    }

    // Compare password
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.json({ success: false, message: 'Incorrect credentials. Please try again.' });
    }

    // Step 2 Verification: Send 6-digit OTP to Email ID (if logged in via email) or Mobile Number (if logged in via mobile)
    const dispatchInfo = await dispatchCustomerLoginOtp({ user, preferEmail: isEmail });

    return res.json({
      success: true,
      requiresOtp: true,
      ...dispatchInfo,
    });
  } catch (error) {
    console.error(error.message);
    return res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
}


//   Check Auth : /api/user/is-auth

export async function isAuth(req, res) {
  try {
    const token = req.cookies.token;

    if (!token) {
      return res.json({ success: false, message: 'Unauthorized: No token' });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const userId = decoded.id;

    const result = await pool.query(
      'SELECT id, name, email, cart_items FROM users WHERE id = $1',
      [userId]
    );

    if (result.rows.length === 0) {
      return res.json({ success: false, message: 'User not found' });
    }

    const user = result.rows[0];

    return res.json({ success: true, user });
  } catch (error) {
    console.error(error.message);
    return res.json({ success: false, message: 'Invalid or expired token' });
  }
}




// logout User : api/user/logout
export async function logout(req, res) {
  try {
    res.clearCookie('token', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'strict',
    });

    return res.json({ success: true, message: 'Logged Out' });
  } catch (error) {
    console.error(error.message);
    res.json({ success: false, message: error.message });
  }
}

// Update User Profile
export async function updateUserProfile(req, res) {
  try {
    const { userId } = req.body; // extracted by authUser middleware
    const { name, phone } = req.body;

    if (!name) {
      return res.json({ success: false, message: "Name is required" });
    }

    const result = await pool.query(
      "UPDATE users SET name = $1, mobile = $2 WHERE id = $3 RETURNING id, name, email, mobile",
      [name, phone, userId]
    );

    if (result.rows.length === 0) {
      return res.json({ success: false, message: "User not found" });
    }

    const updatedUser = result.rows[0];

    return res.json({
      success: true,
      message: "Profile updated successfully",
      user: updatedUser
    });

  } catch (error) {
    console.error(error.message);
    res.json({ success: false, message: error.message });
  }
}

// Google OAuth Sign-In / Sign-Up : /api/user/google-login
export async function googleUserAuth(req, res) {
  try {
    await ensureUserPolicyColumns();
    const { credential, acceptedPolicies } = req.body;
    const googleUser = await verifyGoogleIdToken(credential);

    const existing = await pool.query(
      "SELECT id, name, email, mobile FROM users WHERE LOWER(email) = LOWER($1)",
      [googleUser.email]
    );

    let user;
    if (existing.rows.length > 0) {
      user = existing.rows[0];
    } else {
      if (acceptedPolicies === false) {
        return res.status(400).json({
          success: false,
          message: "Please accept Terms, Cancellation Policy, and Customer Obligations before creating an account."
        });
      }

      const randomSecret = `google_${googleUser.googleId}_${Date.now()}`;
      const hashedPassword = await bcrypt.hash(randomSecret, 10);
      const inserted = await pool.query(
        "INSERT INTO users (name, email, password, accepted_terms, accepted_terms_at) VALUES ($1, $2, $3, TRUE, NOW()) RETURNING id, name, email, mobile",
        [googleUser.name, googleUser.email, hashedPassword]
      );
      user = inserted.rows[0];
    }

    const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET, { expiresIn: "7d" });
    res.cookie("token", token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "strict",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    return res.json({
      success: true,
      message: "Signed in with Google",
      user: { id: user.id, name: user.name, email: user.email, mobile: user.mobile },
    });
  } catch (error) {
    console.error("Google User Auth Error:", error.message);
    return res.status(401).json({ success: false, message: error.message || "Google authentication failed" });
  }
}