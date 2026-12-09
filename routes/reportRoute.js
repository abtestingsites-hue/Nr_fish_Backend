import express from 'express';
import authSeller from '../middleware/authSeller.js';
import { generateReport, listReports, resendReportWhatsApp } from '../controllers/reportController.js';

const reportRouter = express.Router();

reportRouter.post('/generate', authSeller, generateReport);
reportRouter.get('/list', authSeller, listReports);
reportRouter.post('/send-whatsapp/:id', authSeller, resendReportWhatsApp);

export default reportRouter;
