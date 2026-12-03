import jwt from 'jsonwebtoken'


// Login seller : /api/seller/login

export async function sellerLogin (req, res) {
    try {
        const { email, password } = req.body;

    if (password === process.env.SELLER_PASSWORD  && email === process.env.SELLER_EMAIL){
        const token = jwt.sign({email}, process.env.JWT_SECRET, {expiresIn: '7d'});

        res.cookie('sellerToken', token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'strict',
            maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
          });


          return res.json({success: true, message: 'Logged In'});
    }else{
        return res.json({success: false, message: "Invalid Credentials"});
    }
    } catch (error) {
        console.log(error.message);
        res.json({success: false, message: error.message});
    }
}

// Seller is auth : /api/seller/is-auth

export async function isSellerAuth(req, res) {
    try {
     return res.json({success: true})
    } catch (error) {
      console.log(error.message);
      return res.json({ success: false, message: error.message });
    }
  }

// Logout seller : /api/seller/logout

export async function sellerLogout(req, res) {
    try {
        res.clearCookie('sellerToken', {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'strict',
        });
    
        return res.json({ success: true, message: 'Seller Logged Out' });
      } catch (error) {
        console.log(error.message);
        return res.json({ success: false, message: error.message });
      }
}

// Billing Staff Login : /api/seller/billing-login
export async function billingLogin(req, res) {
    try {
        const { email, password } = req.body;
        const billingEmail = process.env.BILLING_EMAIL || 'billing@nrseafood.com';
        const billingPassword = process.env.BILLING_PASSWORD || 'billing123';

        const isValidBilling = email === billingEmail && password === billingPassword;
        const isValidAdmin = email === process.env.SELLER_EMAIL && password === process.env.SELLER_PASSWORD;

        if (isValidBilling || isValidAdmin) {
            const token = jwt.sign({ email, role: 'BILLING' }, process.env.JWT_SECRET, { expiresIn: '7d' });

            res.cookie('billingToken', token, {
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'strict',
                maxAge: 7 * 24 * 60 * 60 * 1000,
            });

            return res.json({ success: true, message: 'Billing Portal Logged In' });
        }

        return res.json({ success: false, message: 'Invalid Billing Credentials' });
    } catch (error) {
        console.log(error.message);
        return res.json({ success: false, message: error.message });
    }
}

// Billing is auth : /api/seller/billing-is-auth
export async function isBillingAuth(req, res) {
    try {
        return res.json({ success: true });
    } catch (error) {
        return res.json({ success: false, message: error.message });
    }
}

// Logout Billing : /api/seller/billing-logout
export async function billingLogout(req, res) {
    try {
        res.clearCookie('billingToken', {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'strict',
        });
        return res.json({ success: true, message: 'Billing Logged Out' });
    } catch (error) {
        return res.json({ success: false, message: error.message });
    }
}