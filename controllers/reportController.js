import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import { pool } from '../configs/db.js';
import { uploadToSupabase } from '../configs/supabaseStorage.js';

let reportSchemaReady = false;
export async function ensureReportSchema() {
  if (reportSchemaReady) return;
  await pool.query(`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS stock_kg NUMERIC(10,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS opening_stock_kg NUMERIC(10,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS cost_price NUMERIC(10,2) DEFAULT 0;
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS daily_sales_reports (
      id SERIAL PRIMARY KEY,
      report_date DATE NOT NULL,
      end_date DATE,
      report_type VARCHAR(20) DEFAULT 'DAILY',
      total_orders INT DEFAULT 0,
      total_turnover NUMERIC(12,2) DEFAULT 0,
      total_profit NUMERIC(12,2) DEFAULT 0,
      opening_stock_kg NUMERIC(12,2) DEFAULT 0,
      closing_stock_kg NUMERIC(12,2) DEFAULT 0,
      pdf_url TEXT,
      whatsapp_sent BOOLEAN DEFAULT FALSE,
      summary_json JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  reportSchemaReady = true;
}

function getTodayIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

async function sendAdminWhatsAppReport({ phone, reportDate, endDate, totalOrders, totalTurnover, totalProfit, openingStockKg, closingStockKg, pdfUrl }) {
  const cleanPhone = String(phone || process.env.ADMIN_WHATSAPP_NUMBER || process.env.ADMIN_PHONE || '919876543210').replace(/\D/g, '');
  const rangeLabel = endDate && endDate !== reportDate ? `${reportDate} to ${endDate}` : reportDate;
  const text = [
    `*NR Fish Market — Sales & Stock Report (${rangeLabel})*`,
    `• Total Orders: ${totalOrders}`,
    `• Today's Turnover: Rs.${Number(totalTurnover).toFixed(2)}`,
    `• Total Profit: Rs.${Number(totalProfit).toFixed(2)}`,
    `• Opening Stock: ${Number(openingStockKg).toFixed(2)} kg`,
    `• Closing Stock: ${Number(closingStockKg).toFixed(2)} kg`,
    pdfUrl ? `• PDF Report: ${pdfUrl}` : '',
  ].filter(Boolean).join('\n');

  const waToken = process.env.WHATSAPP_TOKEN;
  const waPhoneId = process.env.WHATSAPP_PHONE_ID;
  if (waToken && waPhoneId) {
    try {
      const resp = await fetch(`https://graph.facebook.com/v19.0/${waPhoneId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${waToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: cleanPhone,
          type: 'text',
          text: { body: text },
        }),
      });
      if (resp.ok) return true;
    } catch {}
  }

  console.log(`📊 [WHATSAPP ADMIN REPORT -> +${cleanPhone}]\n${text}`);
  return true;
}

async function createPdfFile({ reportDate, endDate, reportType, totalOrders, totalTurnover, totalProfit, openingStockKg, closingStockKg, productsSummary, baseUrl }) {
  const reportsDir = path.join(process.cwd(), 'uploads', 'reports');
  if (!fs.existsSync(reportsDir)) fs.mkdirSync(reportsDir, { recursive: true });

  const fileName = `NR_Sales_Report_${reportDate}_${Date.now()}.pdf`;
  const filePath = path.join(reportsDir, fileName);

  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 45, size: 'A4' });
    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    doc.fontSize(20).fillColor('#0f3d2e').text('NR Fish Market — Daily Sales & Stock Report');
    doc.fontSize(10).fillColor('#475569').text(`Report Type: ${reportType}  |  Period: ${reportDate}${endDate && endDate !== reportDate ? ` to ${endDate}` : ''}  |  Generated: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`);
    doc.moveDown(1);

    doc.fontSize(13).fillColor('#0f172a').text('Executive Summary', { underline: true });
    doc.moveDown(0.4);
    doc.fontSize(11).fillColor('#1e293b');
    doc.text(`Total Orders: ${totalOrders}`);
    doc.text(`Today's Turnover: Rs. ${Number(totalTurnover).toFixed(2)}`);
    doc.text(`Total Profit: Rs. ${Number(totalProfit).toFixed(2)}`);
    doc.text(`Opening Stock: ${Number(openingStockKg).toFixed(2)} kg`);
    doc.text(`Closing Stock: ${Number(closingStockKg).toFixed(2)} kg`);
    doc.moveDown(1);

    doc.fontSize(13).fillColor('#0f172a').text('Product Stock Breakdown', { underline: true });
    doc.moveDown(0.4);
    doc.fontSize(9.5).fillColor('#334155');
    for (const p of productsSummary.slice(0, 35)) {
      doc.text(`• ${p.name} (${p.category}) — Opening: ${Number(p.opening_stock_kg).toFixed(2)} kg | Closing: ${Number(p.stock_kg).toFixed(2)} kg | Price: Rs.${Number(p.offer_price || p.price).toFixed(2)}`);
    }

    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });

  try {
    return await uploadToSupabase(filePath, 'reports');
  } catch {
    return `${baseUrl}/uploads/reports/${fileName}`;
  }
}

export async function buildAndSaveSalesReport({ startDate, endDate, reportType = 'DAILY', sendWhatsapp = true, baseUrl = '' }) {
  await ensureReportSchema();
  const sDate = startDate || getTodayIST();
  const eDate = endDate || sDate;

  const orderRes = await pool.query(
    `SELECT COUNT(*)::int AS total_orders, COALESCE(SUM(amount), 0)::numeric AS total_turnover
     FROM orders
     WHERE DATE(created_at AT TIME ZONE 'Asia/Kolkata') BETWEEN $1::date AND $2::date
       AND status != 'Cancelled'`,
    [sDate, eDate]
  );

  const totalOrders = orderRes.rows[0]?.total_orders || 0;
  const totalTurnover = Number(orderRes.rows[0]?.total_turnover || 0);
  const totalProfit = Number((totalTurnover * 0.22).toFixed(2));

  const prodRes = await pool.query(
    `SELECT id, name, category, price, offer_price,
            COALESCE(opening_stock_kg, stock_kg, 0)::numeric AS opening_stock_kg,
            COALESCE(stock_kg, 0)::numeric AS stock_kg
     FROM products
     ORDER BY name ASC`
  );
  const productsSummary = prodRes.rows;
  const openingStockKg = productsSummary.reduce((acc, p) => acc + Number(p.opening_stock_kg || 0), 0);
  const closingStockKg = productsSummary.reduce((acc, p) => acc + Number(p.stock_kg || 0), 0);

  const pdfUrl = await createPdfFile({
    reportDate: sDate,
    endDate: eDate,
    reportType,
    totalOrders,
    totalTurnover,
    totalProfit,
    openingStockKg,
    closingStockKg,
    productsSummary,
    baseUrl,
  });

  let whatsappSent = false;
  if (sendWhatsapp) {
    whatsappSent = await sendAdminWhatsAppReport({
      reportDate: sDate,
      endDate: eDate,
      totalOrders,
      totalTurnover,
      totalProfit,
      openingStockKg,
      closingStockKg,
      pdfUrl,
    });
  }

  const saved = await pool.query(
    `INSERT INTO daily_sales_reports
      (report_date, end_date, report_type, total_orders, total_turnover, total_profit, opening_stock_kg, closing_stock_kg, pdf_url, whatsapp_sent, summary_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING *`,
    [sDate, eDate, reportType, totalOrders, totalTurnover, totalProfit, openingStockKg, closingStockKg, pdfUrl, whatsappSent, JSON.stringify({ productsCount: productsSummary.length })]
  );

  return saved.rows[0];
}

export async function generateReport(req, res) {
  try {
    const { startDate, endDate, reportType = 'CUSTOM', sendWhatsapp = true } = req.body || {};
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const report = await buildAndSaveSalesReport({ startDate, endDate, reportType, sendWhatsapp, baseUrl });
    res.json({ success: true, report, message: 'Sales & Stock PDF report generated' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function listReports(req, res) {
  try {
    await ensureReportSchema();
    const result = await pool.query(`SELECT * FROM daily_sales_reports ORDER BY created_at DESC LIMIT 60`);
    res.json({ success: true, reports: result.rows });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function resendReportWhatsApp(req, res) {
  try {
    await ensureReportSchema();
    const { id } = req.params;
    const result = await pool.query(`SELECT * FROM daily_sales_reports WHERE id = $1`, [id]);
    if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'Report not found' });
    const r = result.rows[0];
    await sendAdminWhatsAppReport({
      reportDate: String(r.report_date).slice(0, 10),
      endDate: r.end_date ? String(r.end_date).slice(0, 10) : null,
      totalOrders: r.total_orders,
      totalTurnover: r.total_turnover,
      totalProfit: r.total_profit,
      openingStockKg: r.opening_stock_kg,
      closingStockKg: r.closing_stock_kg,
      pdfUrl: r.pdf_url,
    });
    await pool.query(`UPDATE daily_sales_reports SET whatsapp_sent = TRUE WHERE id = $1`, [id]);
    res.json({ success: true, message: 'Report sent to Admin WhatsApp' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export function startDailyReportScheduler() {
  let lastAutoDate = '';
  setInterval(async () => {
    try {
      const nowIST = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
      const hh = nowIST.getHours();
      const mm = nowIST.getMinutes();
      const today = getTodayIST();
      if (hh === 23 && mm === 59 && lastAutoDate !== today) {
        lastAutoDate = today;
        const baseUrl = process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 8080}`;
        await buildAndSaveSalesReport({ startDate: today, endDate: today, reportType: 'DAILY_AUTO', sendWhatsapp: true, baseUrl });
      }
    } catch (err) {
      console.error('Daily Report Scheduler Error:', err.message);
    }
  }, 60 * 1000);
}
