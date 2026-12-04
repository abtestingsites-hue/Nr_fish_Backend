import express from 'express'
import {
  isSellerAuth,
  sellerLogin,
  googleSellerLogin,
  verifySeller2FA,
  resendSeller2FA,
  sellerLogout,
  billingLogin,
  googleBillingLogin,
  isBillingAuth,
  billingLogout
} from '../controllers/sellerController.js';
import authSeller, { authBilling } from '../middleware/authSeller.js';

import { addDeliveryPartner, getDeliveryPartners, updatePartnerStatus, assignOrderToPartner } from '../controllers/adminController.js';

const sellerRouter = express.Router();

sellerRouter.post('/login', sellerLogin);
sellerRouter.post('/google-login', googleSellerLogin);
sellerRouter.post('/verify-2fa', verifySeller2FA);
sellerRouter.post('/resend-2fa', resendSeller2FA);
sellerRouter.get('/is-auth', authSeller, isSellerAuth);
sellerRouter.get('/logout', sellerLogout);

// Separate Billing Staff Auth Routes
sellerRouter.post('/billing-login', billingLogin);
sellerRouter.post('/billing-google-login', googleBillingLogin);
sellerRouter.get('/billing-is-auth', authBilling, isBillingAuth);
sellerRouter.get('/billing-logout', billingLogout);

// Delivery Partner Management Routes (Admin Protected)
sellerRouter.post('/add-delivery-partner', authSeller, addDeliveryPartner);
sellerRouter.get('/delivery-partners', authSeller, getDeliveryPartners);
sellerRouter.post('/partner-status', authSeller, updatePartnerStatus);
sellerRouter.post('/assign-order', authSeller, assignOrderToPartner);


export default sellerRouter;