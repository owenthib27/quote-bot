import express from "express";
import cors from "cors";
import { google } from "googleapis";

const app = express();
app.use(cors());
app.use(express.json());

// ===== PRICING =====
const PRICING = {
  minimum: 1000,
  hourly_rate: 100,
  mile_rate: 1,
  complexity_mult: { basic: 1.0, standard: 1.15, advanced: 1.35 },
  range_low_mult: 0.9,
  range_high_mult: 1.15
};

function eligibility(inputs) {
  const hours = Number(inputs.estimated_hours || 0);
  const miles = Number(inputs.roundtrip_miles || 0);
  const complexity = (inputs.complexity || "").toLowerCase();
  const rush = Boolean(inputs.rush);
  const special = Boolean(inputs.special_requirements && inputs.special_requirements.trim());

  if (rush) return { eligible: false, reason: "Rush requests require review." };
  if (special) return { eligible: false, reason: "Special requirements flagged." };
  if (hours <= 0) return { eligible: false, reason: "Hours must be provided." };
  if (hours > 40) return { eligible: false, reason: "Over 40 hours requires review." };
  if (miles > 150) return { eligible: false, reason: "Over 150 miles requires review." };
  if (complexity === "advanced") return { eligible: false, reason: "Advanced complexity requires review." };

  return { eligible: true, reason: "Eligible for automated range quote." };
}

function calcQuote(inputs) {
  const hours = Number(inputs.estimated_hours || 0);
  const miles = Number(inputs.roundtrip_miles || 0);
  const complexityKey = (inputs.complexity || "standard").toLowerCase();
  const mult = PRICING.complexity_mult[complexityKey] ?? PRICING.complexity_mult.standard;

  const base = Math.max(PRICING.minimum, (hours * PRICING.hourly_rate) + (miles * PRICING.mile_rate));
  const adjusted = base * mult;

  return {
    price_low: Math.round(adjusted * PRICING.range_low_mult),
    price_high: Math.round(adjusted * PRICING.range_high_mult),
    assumptions: [
      "Quote is a range based on your inputs.",
      "Final scope confirmation may adjust totals.",
      "Quote valid for 14 days."
    ]
  };
}

function newQuoteId() {
  const n = Math.floor(Math.random() * 900000) + 100000;
  return `QR-${new Date().getFullYear()}-${n}`;
}

// ===== GOOGLE SHEETS AUTH (from env var) =====
function getAuthFromEnv() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("Missing GOOGLE_SERVICE_ACCOUNT_JSON env var");

  const creds = JSON.parse(raw);
  const scopes = ["https://www.googleapis.com/auth/spreadsheets"];
  return new google.auth.JWT(creds.client_email, null, creds.private_key, scopes);
}

async function appendToSheet(record) {
  const sheetId = process.env.GOOGLE_SHEET_ID;
  const tabName = process.env.GOOGLE_SHEET_TAB || "Production List";
  if (!sheetId) throw new Error("Missing GOOGLE_SHEET_ID env var");

  const auth = getAuthFromEnv();
  const sheets = google.sheets({ version: "v4", auth });

  const r = record;
  const row = [
    r.created_at,
    r.quote_id,
    r.status,
    r.customer?.name || "",
    r.customer?.company || "",
    r.customer?.email || "",
    r.customer?.phone || "",
    r.job?.goal || "",
    r.job?.start_date || "",
    r.job?.work_mode || "",
    r.job?.location || "",
    r.job?.scope_inputs?.estimated_hours ?? "",
    r.job?.scope_inputs?.roundtrip_miles ?? "",
    r.job?.scope_inputs?.complexity ?? "",
    r.job?.scope_inputs?.rush ? "YES" : "NO",
    r.job?.scope_inputs?.special_requirements || "",
    r.estimate?.price_low ?? "",
    r.estimate?.price_high ?? "",
    r.internal?.routing_reason || ""
  ];

  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: `${tabName}!A:A`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [row] }
  });
}

app.post("/api/quote", async (req, res) => {
  try {
    const payload = req.body;

    if (!payload?.customer?.name || !payload?.customer?.email) {
      return res.status(400).json({ ok: false, error: "Name and email are required." });
    }

    const inputs = payload?.job?.scope_inputs || {};
    const gate = eligibility(inputs);
    const estimate = calcQuote(inputs);

    const record = {
      quote_id: newQuoteId(),
      created_at: new Date().toISOString(),
      status: gate.eligible ? "AUTO_APPROVED" : "NEEDS_REVIEW",
      customer: payload.customer,
      job: payload.job,
      estimate,
      internal: { routing_reason: gate.reason, confidence: gate.eligible ? 0.8 : 0.55 }
    };

    await appendToSheet(record);

    return res.json({ ok: true, record });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/health", (req, res) => res.send("ok"));

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`Running on port ${PORT}`));
