// api/_owner-splits.js  (the leading underscore keeps Vercel from treating this as an endpoint)
// Turns the owner splits the AI read off a scale ticket into the haul's share-crop split:
// shipments.split_partner_id (which partner) and shipments.split_pct (THE PARTNER's percentage;
// ours is 100 - split_pct), the same meaning the owner page and the bin split use.

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const WORDS_TO_IGNORE = new Set(["farm", "farms", "family", "inc", "llc", "co", "company", "partnership", "the", "and", "of", "grain", "ag"]);
const keyWords = (s) => norm(s).split(" ").filter((w) => w.length > 2 && !WORDS_TO_IGNORE.has(w));
const isUs = (name) => /\bufer\b/i.test(String(name || ""));

// A ticket owner name -> one of our partners, if it clearly is exactly one of them.
function matchPartner(name, partners) {
  const n = norm(name);
  if (!n) return null;
  const exact = partners.filter((p) => norm(p.name) === n);
  if (exact.length === 1) return exact[0];
  const words = keyWords(name);
  const hits = partners.filter((p) => {
    const pn = norm(p.name);
    if (pn && (n.includes(pn) || pn.includes(n))) return true;
    const pw = keyWords(p.name);
    return words.length > 0 && pw.length > 0 && words.some((w) => pw.includes(w));
  });
  return hits.length === 1 ? hits[0] : null;
}

// Returns { partnerId, pct, partnerName } to apply, or { skip: "why" } when a person should look instead.
function pickPartnerSplit(ownerSplits, partners) {
  if (!Array.isArray(ownerSplits) || ownerSplits.length === 0) return { skip: "no owner splits on the ticket" };
  const others = ownerSplits.filter((o) => o && !isUs(o.name));
  const ours = ownerSplits.filter((o) => o && isUs(o.name));
  if (others.length === 0) return { skip: "only our own name on the ticket" };
  if (others.length > 1) return { skip: "more than one other owner on the ticket" };
  const other = others[0];
  const partner = matchPartner(other.name, partners || []);
  if (!partner) return { skip: `"${other.name}" is not a known share-crop partner` };

  const validPct = (v) => typeof v === "number" && Number.isFinite(v) && v > 0 && v < 100;
  let pct = validPct(other.pct) ? other.pct : null;
  if (pct == null) {
    // no percentage printed: work it out from the quantities, in whichever unit every split has
    for (const unit of ["net_lb", "net_bu"]) {
      const vals = ownerSplits.map((o) => o && o[unit]);
      if (vals.every((v) => typeof v === "number" && v >= 0)) {
        const total = vals.reduce((a, b) => a + b, 0);
        if (total > 0) { const p = (other[unit] / total) * 100; if (validPct(p)) { pct = p; break; } }
      }
    }
  }
  if (pct == null) return { skip: "no percentage on the ticket and none can be worked out" };
  // if our own percentage is printed too, the two must add up to 100 — otherwise something was misread
  const ourPct = ours.map((o) => o.pct).find((v) => typeof v === "number");
  if (ourPct != null && Math.abs(ourPct + pct - 100) > 1) return { skip: `percentages ${ourPct} + ${pct} don't add to 100` };
  return { partnerId: partner.id, partnerName: partner.name, pct: Math.round(pct * 100) / 100 };
}

// Reads the partners, picks the split, and writes it onto the haul — only when the haul has no split yet,
// so a split someone set by hand (or that came from the bin) is never overwritten.
async function applyOwnerSplitToHaul({ supabaseUrl, serviceKey, shipmentClientId, ownerSplits, fetchFn = fetch }) {
  if (!shipmentClientId || !Array.isArray(ownerSplits) || ownerSplits.length === 0) return { skipped: "nothing to apply" };
  const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
  const pRes = await fetchFn(`${supabaseUrl}/rest/v1/partners?select=id,name`, { headers });
  if (!pRes.ok) return { skipped: `could not read partners (${pRes.status})` };
  const pick = pickPartnerSplit(ownerSplits, await pRes.json());
  if (pick.skip) return { skipped: pick.skip };
  const upd = await fetchFn(`${supabaseUrl}/rest/v1/shipments?client_id=eq.${encodeURIComponent(shipmentClientId)}&split_partner_id=is.null`, {
    method: "PATCH",
    headers: { ...headers, "content-type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify({ split_partner_id: pick.partnerId, split_pct: pick.pct }),
  });
  if (!upd.ok) return { skipped: `could not update the haul (${upd.status})` };
  const rows = await upd.json();
  return rows.length ? { applied: { partner: pick.partnerName, partner_pct: pick.pct } } : { skipped: "haul already has a split" };
}

module.exports = { pickPartnerSplit, matchPartner, applyOwnerSplitToHaul };
