// backend/routes/process.js
const express = require("express");
const multer = require("multer");
const xlsx = require("xlsx");
const path = require("path");
const fs = require("fs");
const PDFDocument = require("pdfkit");

const { fetchLeetCodeData } = require("../services/leetcodeService");

const router = express.Router();

// Multer disk storage (reuses same uploads folder)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, "uploads/"),
  filename: (req, file, cb) => cb(null, Date.now() + "-" + file.originalname)
});
const upload = multer({ storage, limits: { fileSize: 15 * 1024 * 1024 } }); // 15MB

// Simple concurrency runner: runs task functions with concurrency limit
async function runWithConcurrency(tasks, limit = 5) {
  let i = 0;
  const results = new Array(tasks.length);
  async function worker() {
    while (true) {
      const idx = i++;
      if (idx >= tasks.length) break;
      try {
        results[idx] = await tasks[idx]();
      } catch (e) {
        results[idx] = null;
      }
    }
  }
  const workers = [];
  for (let w = 0; w < Math.min(limit, tasks.length); w++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

// Heuristic to find column keys for name & handle
function detectColumns(sampleRow = {}) {
  const keys = Object.keys(sampleRow).map(k => k.toLowerCase());
  let nameKey = null;
  let handleKey = null;

  // name candidates
  const nameCandidates = ["name", "student", "full name", "student name"];
  const handleCandidates = [
    "handle",
    "leetcode",
    "leetcode handle",
    "lc",
    "username",
    "user",
    "handle name"
  ];

  for (const k of Object.keys(sampleRow)) {
    const kl = k.toLowerCase();
    if (!nameKey && nameCandidates.some(c => kl.includes(c))) nameKey = k;
    if (!handleKey && handleCandidates.some(c => kl.includes(c))) handleKey = k;
  }

  // fallback: first column = name, second = handle
  if (!nameKey && keys.length >= 1) nameKey = Object.keys(sampleRow)[0];
  if (!handleKey && keys.length >= 2) handleKey = Object.keys(sampleRow)[1];

  return { nameKey, handleKey };
}

router.post("/", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "No file uploaded" });

    // Read Excel
    const filePath = path.resolve(req.file.path);
    const workbook = xlsx.readFile(filePath);
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = xlsx.utils.sheet_to_json(sheet, { defval: "" });

    // cleanup file
    try { fs.unlinkSync(filePath); } catch (e) { /* ignore */ }

    if (!rows || rows.length === 0) {
      return res.status(400).json({ message: "Excel sheet is empty or not readable" });
    }

    // Detect keys and build students array
    const { nameKey, handleKey } = detectColumns(rows[0]);
    const students = rows.map(r => {
      return {
        name: (r[nameKey] || "").toString().trim(),
        handle: (r[handleKey] || r["handle"] || r["leetcode"] || "").toString().trim()
      };
    }).filter(s => s.handle && s.handle.length > 0);

    if (students.length === 0) {
      return res.status(400).json({ message: "No leetcode handles found in the sheet" });
    }

    // Optionally limit to avoid huge loads
    const MAX = 300;
    if (students.length > MAX) {
      // you can change this behavior if you want
      return res.status(400).json({ message: `Too many rows (max ${MAX}). Reduce and try again.` });
    }

    // Prepare tasks to fetch leetcode data
    const tasks = students.map(s => async () => {
      const data = await fetchLeetCodeData(s.handle);
      // normalize returned fields - adapt if your service uses different names
      const rating = data.contestRating ?? data.rating ?? 0;
      const problemsSolved = data.questionsSolved ?? data.problemsSolved ?? data.totalSolved ?? 0;
      return {
        name: s.name || data.name || s.handle,
        handle: s.handle,
        rating: Number(rating) || 0,
        problemsSolved: Number(problemsSolved) || 0
      };
    });

    // Run with concurrency 5 (safe default)
    const results = await runWithConcurrency(tasks, 5);

    // Sort by rating desc, then problemsSolved desc
    const validResults = results.map(r => r || { name: "", handle: "", rating: 0, problemsSolved: 0 });
    validResults.sort((a, b) => {
      if (b.rating === a.rating) return b.problemsSolved - a.problemsSolved;
      return b.rating - a.rating;
    });

    // Add rank
    validResults.forEach((r, idx) => r.rank = idx + 1);

    // Generate PDF and stream back
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", "attachment; filename=leetcode_rankings.pdf");

    const doc = new PDFDocument({ margin: 50, size: "A4" });
    doc.pipe(res);

    // Title
    doc.fontSize(18).font("Helvetica-Bold").text("LeetCode Rankings", { align: "center" });
    doc.moveDown(1);

    // Table layout settings
    const startX = 50;
    const totalWidth = 500; // A4 - margins ~= 500
    const colWidths = {
      rank: 40,
      name: 200,
      handle: 140,
      rating: 60,
      solved: 60
    };
    const colX = {
      rank: startX,
      name: startX + colWidths.rank,
      handle: startX + colWidths.rank + colWidths.name,
      rating: startX + colWidths.rank + colWidths.name + colWidths.handle,
      solved: startX + colWidths.rank + colWidths.name + colWidths.handle + colWidths.rating
    };

    let y = doc.y + 10;
    const rowHeight = 22;

    // Header
    doc.save();
    doc.rect(startX - 6, y - 6, totalWidth + 12, rowHeight + 8).fill("#eeeeee");
    doc.fillColor("black");
    doc.font("Helvetica-Bold").fontSize(11);
    doc.text("Rank", colX.rank, y, { width: colWidths.rank, align: "left" });
    doc.text("Name", colX.name, y, { width: colWidths.name, align: "left" });
    doc.text("Handle", colX.handle, y, { width: colWidths.handle, align: "left" });
    doc.text("Rating", colX.rating, y, { width: colWidths.rating, align: "right" });
    doc.text("Solved", colX.solved, y, { width: colWidths.solved, align: "right" });
    doc.restore();
    y += rowHeight + 6;

    // Horizontal divider
    doc.moveTo(startX - 6, y - 6).lineTo(startX - 6 + totalWidth + 12, y - 6).stroke();

    // Rows with pagination
    doc.font("Helvetica").fontSize(10);
    for (let i = 0; i < validResults.length; i++) {
      const row = validResults[i];

      // page break if needed
      if (y + rowHeight > doc.page.height - doc.page.margins.bottom - 20) {
        doc.addPage();
        y = doc.y + 10;
      }

      // alternating background
      if (i % 2 === 0) {
        doc.save();
        doc.rect(startX - 6, y - 4, totalWidth + 12, rowHeight + 6).fill("#ffffff");
        doc.restore();
      } else {
        doc.save();
        doc.rect(startX - 6, y - 4, totalWidth + 12, rowHeight + 6).fill("#fafafa");
        doc.restore();
      }

      // text
      doc.fillColor("black");
      doc.text(String(row.rank), colX.rank, y, { width: colWidths.rank, align: "left" });
      doc.text(row.name || "-", colX.name, y, { width: colWidths.name, align: "left" });
      doc.text(row.handle || "-", colX.handle, y, { width: colWidths.handle, align: "left" });
      doc.text(String(row.rating || 0), colX.rating, y, { width: colWidths.rating, align: "right" });
      doc.text(String(row.problemsSolved || 0), colX.solved, y, { width: colWidths.solved, align: "right" });

      y += rowHeight;
    }

    doc.end();
  } catch (error) {
    console.error("PROCESS ERROR:", error);
    if (!res.headersSent) res.status(500).json({ message: "Server error processing file" });
  }
});

module.exports = router;
