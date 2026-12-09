// Payslip PDF (PAYROLL.md §7). Rendered only from the stored snapshot, with pdfkit's
// built-in Helvetica: no font files, no browser, no network. The ₹ glyph is not in
// Helvetica, so amounts are printed as "Rs. 31,200.00".

import PDFDocument from 'pdfkit';

import { formatINR } from '../lib/money.js';

const PAGE_MARGIN = 45;
const PAGE_WIDTH = 595.28;
const CONTENT_WIDTH = PAGE_WIDTH - PAGE_MARGIN * 2;
const MUTED = '#6b7280';
const RULE = '#e5e7eb';

function money(paise) {
  return `Rs. ${formatINR(paise).replace('₹', '')}`;
}

function rule(doc, y) {
  doc
    .save()
    .strokeColor(RULE)
    .lineWidth(1)
    .moveTo(PAGE_MARGIN, y)
    .lineTo(PAGE_MARGIN + CONTENT_WIDTH, y)
    .stroke()
    .restore();
}

function labelValue(doc, label, value, x, y, width) {
  doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(label, x, y, { width });
  doc.font('Helvetica').fontSize(10).fillColor('#1f2937').text(value || '—', x, y + 11, { width });
}

function draw(doc, snapshot) {
  const { company, employee, attendance, amounts } = snapshot;
  const left = PAGE_MARGIN;
  const right = PAGE_MARGIN + CONTENT_WIDTH;

  // Header: company on the left, payslip identity on the right.
  doc.font('Helvetica-Bold').fontSize(16).fillColor('#1f2937');
  doc.text(company.name, left, PAGE_MARGIN, { width: 300 });

  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  if (company.address) doc.text(company.address, left, doc.y + 2, { width: 300 });

  doc.font('Helvetica-Bold').fontSize(18).fillColor('#1f2937');
  doc.text('PAYSLIP', right - 220, PAGE_MARGIN, { width: 220, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  doc.text(`Month: ${snapshot.monthText}`, right - 220, PAGE_MARGIN + 22, { width: 220, align: 'right' });
  doc.text(`Payslip no: ${snapshot.payslipNo}`, right - 220, PAGE_MARGIN + 34, { width: 220, align: 'right' });
  doc.text(`Date generated: ${snapshot.generatedAtText}`, right - 220, PAGE_MARGIN + 46, {
    width: 220,
    align: 'right',
  });
  if (snapshot.payDate) {
    doc.text(`Pay date: ${snapshot.payDate}`, right - 220, PAGE_MARGIN + 58, { width: 220, align: 'right' });
  }

  let y = 118;
  rule(doc, y);
  y += 12;

  // Employee block: three columns.
  const columns = employee.pfNumber ? 4 : 3; // the PF number is printed only for PF members
  const columnWidth = (CONTENT_WIDTH - 10 * (columns - 1)) / columns;
  const columnX = (index) => left + (columnWidth + 10) * index;
  labelValue(doc, 'Employee name', employee.name, columnX(0), y, columnWidth);
  labelValue(doc, 'Employee ID', employee.empCode, columnX(1), y, columnWidth);
  labelValue(doc, 'Designation', employee.designation, columnX(2), y, columnWidth);
  if (employee.pfNumber) labelValue(doc, 'PF number', employee.pfNumber, columnX(3), y, columnWidth);

  y += 44;
  rule(doc, y);
  y += 12;

  // Attendance summary.
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#1f2937').text('ATTENDANCE SUMMARY', left, y);
  y += 18;

  const cells = [
    ['Days in month', String(attendance.daysInMonth)],
    ['Worked days', attendance.workedDaysText],
    ['Leaves (paid / unpaid)', `${attendance.paidLeaveDays} / ${attendance.unpaidLeaveDays}`],
    ['Half days', String(attendance.halfDays)],
    ['Overtime days', attendance.otDaysText],
  ];
  const cellWidth = CONTENT_WIDTH / cells.length;
  cells.forEach(([label, value], index) => {
    const x = left + cellWidth * index;
    doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(label, x, y, { width: cellWidth - 6 });
    doc.font('Helvetica').fontSize(10).fillColor('#1f2937').text(value, x, y + 12, { width: cellWidth - 6 });
  });

  y += 48;
  rule(doc, y);
  y += 14;

  // Earnings and deductions, side by side.
  const half = (CONTENT_WIDTH - 24) / 2;
  const leftX = left;
  const rightX = left + half + 24;

  doc.font('Helvetica-Bold').fontSize(10).fillColor('#1f2937').text('EARNINGS', leftX, y, { width: half });
  doc.text('Amount (Rs.)', leftX, y, { width: half, align: 'right' });
  doc.text('DEDUCTIONS', rightX, y, { width: half });
  doc.text('Amount (Rs.)', rightX, y, { width: half, align: 'right' });

  const earnings = [
    ['Basic salary', amounts.basicPaise],
    ['Extra day pay', amounts.extraDayPayPaise ?? 0],
    ['Bonus', amounts.bonusPaise],
    ['Incentive', amounts.incentivePaise],
    ['Overtime pay', amounts.otPayPaise],
  ];
  const deductions = [
    ['Leave deduction', amounts.leaveDeductionPaise],
    ['Sunday pay cut', amounts.sundayDeductionPaise ?? 0],
    ...(employee.pfNumber ? [['Provident Fund (PF)', amounts.pfDeductionPaise ?? 0]] : []),
    [
      snapshot.note ? `Other deduction (${snapshot.note})` : 'Other deduction',
      amounts.otherDeductionPaise,
    ],
  ];

  let rowY = y + 18;
  const rows = Math.max(earnings.length, deductions.length);
  for (let index = 0; index < rows; index += 1) {
    if (earnings[index]) {
      doc.font('Helvetica').fontSize(9).fillColor('#1f2937')
        .text(earnings[index][0], leftX, rowY, { width: half - 90 });
      doc.text(money(earnings[index][1]), leftX, rowY, { width: half, align: 'right' });
    }
    if (deductions[index]) {
      doc.font('Helvetica').fontSize(9).fillColor('#1f2937')
        .text(deductions[index][0], rightX, rowY, { width: half - 90, lineBreak: false, ellipsis: true });
      doc.text(money(deductions[index][1]), rightX, rowY, { width: half, align: 'right' });
    }
    rowY += 16;
  }

  rowY += 2;
  rule(doc, rowY);
  rowY += 8;

  doc.font('Helvetica-Bold').fontSize(9).fillColor('#1f2937')
    .text('Total earnings', leftX, rowY, { width: half - 90 });
  doc.text(money(amounts.totalEarningsPaise), leftX, rowY, { width: half, align: 'right' });
  doc.text('Total deductions', rightX, rowY, { width: half - 90 });
  doc.text(money(amounts.totalDeductionsPaise), rightX, rowY, { width: half, align: 'right' });

  rowY += 26;
  rule(doc, rowY);
  rowY += 12;

  // Net pay and amount in words.
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#1f2937')
    .text('NET PAY  (Total earnings - Total deductions)', left, rowY, { width: CONTENT_WIDTH - 180 });
  doc.font('Helvetica-Bold').fontSize(13)
    .text(money(amounts.netPaise), right - 180, rowY - 1, { width: 180, align: 'right' });

  rowY += 22;
  doc.font('Helvetica-Oblique').fontSize(9).fillColor(MUTED)
    .text(snapshot.amountInWords ?? '', left, rowY, { width: CONTENT_WIDTH });

  rowY += 30;
  rule(doc, rowY);
  rowY += 10;
  doc.font('Helvetica').fontSize(8).fillColor(MUTED)
    .text('This is a computer-generated payslip.', left, rowY)
    .text(`Generated by ${snapshot.generatedByName}`, left, rowY + 11);
}

/** @returns {Promise<Buffer>} a one-page A4 PDF, built from the snapshot only. */
export function renderPayslipPdf(snapshot) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: PAGE_MARGIN,
      info: {
        Title: `Payslip ${snapshot.payslipNo}`,
        Author: snapshot.company.name,
        Subject: `Payslip for ${snapshot.monthText}`,
      },
    });

    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    try {
      draw(doc, snapshot);
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}
