// transfer.js
// Bin-to-bin transfers on the drivers' Deliveries page: grain moved from one bin to another (no buyer, no
// affidavit). Three taps: the bin it comes from, the bin it goes to, then how much. Saved on the phone first
// (works offline) and synced into kiosk_transfers, where a trigger turns it into a normal bin transfer
// (add-kiosk-transfers.sql) — it moves bushels out of one bin and into the other on the owner page.

import { queueTransfer } from "./db.js";
import { syncSoon } from "./sync.js";

const CROPS = ["Corn", "Soybeans", "Oats"];
const LB_PER_BU = { Corn: 56, Soybeans: 60, Oats: 32 };
const normCrop = (c) => (c === "Beans" ? "Soybeans" : c || null);
const num = (v) => (v === "" || v == null || isNaN(Number(v)) ? null : Number(v));
const fmtNum = (n, d = 0) => Number(n).toLocaleString(undefined, { maximumFractionDigits: d });

// shrink a photo so it uploads quickly over a weak connection
async function compressImage(file, maxDim = 1600, quality = 0.8) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed"))), "image/jpeg", quality));
}

export function createTransfer(ctx) {
  const { state, setState, h, bigButton, linkButton, badge, COLORS, HEAD, BODY } = ctx;
  const t = {
    fromId: null,
    toId: null,
    site: null,
    crop: null,
    unit: "bu", // "bu" | "lb"
    amount: "",
    ticket: "",
    gross: "",
    tare: "",
    moisture: "",
    testWeight: "",
    photo: null,
    photoUrl: null,
    photoBusy: false,
    notes: "",
    error: "",
    warn: "", // shown once; pressing Save again confirms it
    saving: false,
    done: null,
  };

  const col = () => h("div", { style: "display:flex;flex-direction:column;gap:14px;" });
  const add = (parent, ...kids) => { kids.forEach((k) => k && parent.appendChild(k)); return parent; };
  const title = (x) => h("div", { style: `${HEAD}font-size:22px;font-weight:700;color:${COLORS.text};` }, x);
  const hint = (x) => h("div", { style: `font-size:13px;color:${COLORS.textMuted};margin-top:-8px;` }, x);
  const label = (x) => h("div", { style: `font-size:13px;color:${COLORS.textMuted};` }, x);
  const emptyNote = (x) => h("div", { style: `border:1px dashed ${COLORS.border};border-radius:10px;padding:20px;color:${COLORS.textMuted};font-size:13px;text-align:center;` }, x);
  const choiceStyle = (selected) =>
    `${BODY}padding:14px 16px;border-radius:10px;border:1px solid ${selected ? COLORS.gold : COLORS.border};background:${selected ? COLORS.goldDark : COLORS.panelAlt};color:${selected ? COLORS.gold : COLORS.text};font-size:15px;font-weight:600;cursor:pointer;text-align:left;`;
  const inputStyle = `${BODY}font-size:18px;padding:12px;border-radius:8px;border:1px solid ${COLORS.border};background:${COLORS.panel};color:${COLORS.text};width:100%;box-sizing:border-box;`;
  const rerender = () => setState({});

  const binById = (id) => state.bins.find((b) => b.id === id);
  const binName = (id) => { const b = binById(id); return b ? `${b.name} (${b.site})` : id || "—"; };
  const bushelsIn = (b) => (b && b.bushels_in_bin != null && !isNaN(Number(b.bushels_in_bin)) ? Number(b.bushels_in_bin) : null);

  function begin() {
    if (t.photoUrl) URL.revokeObjectURL(t.photoUrl);
    Object.assign(t, { fromId: null, toId: null, crop: null, unit: "bu", amount: "", ticket: "", gross: "", tare: "", moisture: "", testWeight: "", photo: null, photoUrl: null, photoBusy: false, notes: "", error: "", warn: "", saving: false, done: null });
    setState({ screen: "transferFrom" });
  }

  // One bin picker, used for both ends: site chips, then the bins at that site.
  function binPicker({ heading, sub, selectedId, exclude, onPick, backTo }) {
    const wrap = col();
    add(wrap, title(heading), sub ? hint(sub) : null);
    const bins = state.bins.filter((b) => b.active !== false);
    if (bins.length === 0) {
      add(wrap, emptyNote("No bins synced yet. Make sure this device has connected to the internet at least once since setup."), linkButton("← Back", backTo));
      return wrap;
    }
    const sites = [...new Set(bins.map((b) => b.site))];
    if (!t.site || !sites.includes(t.site)) t.site = (binById(selectedId) || {}).site || (sites.includes("HOME") ? "HOME" : sites[0]);
    add(wrap, h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;" }, sites.map((site) =>
      h("button", { style: `${choiceStyle(t.site === site)}padding:10px 14px;font-size:13px;`, onclick: () => { t.site = site; rerender(); } }, site))));
    const list = h("div", { style: "display:flex;flex-direction:column;gap:10px;" });
    bins.filter((b) => b.site === t.site).forEach((b) => {
      const blocked = b.id === exclude;
      const lvl = bushelsIn(b);
      list.appendChild(h("button", {
        "data-bin": b.id,
        style: `${choiceStyle(selectedId === b.id)}display:flex;align-items:center;justify-content:space-between;${blocked ? "opacity:0.35;" : ""}`,
        disabled: blocked,
        onclick: () => onPick(b),
      }, [
        h("div", {}, [
          h("div", { style: "font-size:16px;font-weight:600;" }, b.name),
          h("div", { style: `font-size:13px;font-weight:400;color:${COLORS.textMuted};` }, `${normCrop(b.crop) || "—"}${lvl != null ? ` · about ${fmtNum(lvl)} bu in it` : ""}`),
        ]),
        b.status ? badge(b.status) : null,
      ]));
    });
    add(wrap, list, linkButton("← Back", backTo));
    return wrap;
  }

  function fromScreen() {
    return binPicker({
      heading: "Move grain FROM which bin?",
      sub: "Bin to bin transfer",
      selectedId: t.fromId,
      exclude: null,
      onPick: (b) => { t.fromId = b.id; t.crop = normCrop(b.crop) || t.crop; t.error = ""; t.warn = ""; t.site = null; setState({ screen: "transferTo" }); },
      backTo: () => setState({ screen: "home" }),
    });
  }
  function toScreen() {
    return binPicker({
      heading: "Move it TO which bin?",
      sub: `From ${binName(t.fromId)}`,
      selectedId: t.toId,
      exclude: t.fromId,
      onPick: (b) => { t.toId = b.id; t.error = ""; t.warn = ""; setState({ screen: "transferAmount" }); },
      backTo: () => setState({ screen: "transferFrom" }),
    });
  }

  // the weight on the ticket (gross minus tare), when both are filled in and no amount was typed
  const ticketNetLb = () => { const g = num(t.gross), ta = num(t.tare); return g > 0 && ta >= 0 && g > ta ? g - ta : null; };
  function amountBushels() {
    if (!(num(t.amount) > 0) && ticketNetLb()) return Math.round((ticketNetLb() / (LB_PER_BU[t.crop] || 56)) * 100) / 100;
    const v = num(t.amount);
    if (!(v > 0)) return null;
    return t.unit === "bu" ? Math.round(v * 100) / 100 : Math.round((v / (LB_PER_BU[t.crop] || 56)) * 100) / 100;
  }

  function amountScreen() {
    const wrap = col();
    const from = binById(t.fromId), to = binById(t.toId);
    if (!from || !to) { add(wrap, emptyNote("Something's missing — start again."), linkButton("← Home", () => setState({ screen: "home" }))); return wrap; }
    add(wrap, title("How much?"));
    add(wrap, h("div", { style: `background:${COLORS.panelAlt};border:1px solid ${COLORS.border};border-radius:10px;padding:14px 16px;font-size:14px;color:${COLORS.text};` },
      `${binName(t.fromId)}  →  ${binName(t.toId)}`));

    add(wrap, label("Crop"));
    add(wrap, h("div", { style: "display:flex;gap:8px;" }, CROPS.map((c) =>
      h("button", { style: `${choiceStyle(t.crop === c)}flex:1;text-align:center;padding:10px;font-size:14px;`, onclick: () => { t.crop = c; t.warn = ""; rerender(); } }, c))));

    add(wrap, label("Amount moved"));
    add(wrap, h("div", { style: "display:flex;gap:8px;" }, [["bu", "Bushels"], ["lb", "Weight (lb)"]].map(([u, text]) =>
      h("button", { style: `${choiceStyle(t.unit === u)}flex:1;text-align:center;padding:10px;font-size:14px;`, onclick: () => { t.unit = u; t.warn = ""; rerender(); } }, text))));
    add(wrap, h("input", {
      inputmode: "decimal", "data-field": "amount", placeholder: t.unit === "bu" ? "e.g. 900" : "e.g. 50,000", value: t.amount, style: inputStyle,
      oninput: (e) => { t.amount = e.target.value.replace(/[^0-9.]/g, ""); t.error = ""; t.warn = ""; const b = amountBushels(); if (conv) conv.textContent = t.unit === "lb" && b ? `≈ ${fmtNum(b, 1)} bu at ${LB_PER_BU[t.crop] || 56} lb/bu` : ""; },
    }));
    const conv = h("div", { style: `font-size:12px;color:${COLORS.textMuted};margin-top:-6px;` }, t.unit === "lb" && amountBushels() ? `≈ ${fmtNum(amountBushels(), 1)} bu at ${LB_PER_BU[t.crop] || 56} lb/bu` : "");
    add(wrap, conv);

    add(wrap, h("div", { style: `${HEAD}font-size:16px;font-weight:700;color:${COLORS.text};margin-top:6px;` }, "Scale ticket (if it was weighed)"));
    add(wrap, label("Ticket number"));
    add(wrap, h("input", { "data-field": "ticket", placeholder: "optional", value: t.ticket, style: inputStyle, oninput: (e) => { t.ticket = e.target.value; } }));
    const numField = (key, text, ph) => {
      add(wrap, label(text));
      add(wrap, h("input", { inputmode: "decimal", "data-field": key, placeholder: ph, value: t[key], style: inputStyle, oninput: (e) => { t[key] = e.target.value.replace(/[^0-9.]/g, ""); t.error = ""; } }));
    };
    numField("gross", "Gross weight (lb)", "optional");
    numField("tare", "Tare weight (lb)", "optional");
    numField("moisture", "Moisture %", "optional");
    numField("testWeight", "Test weight", "optional");
    // Photo: a real file input laid invisibly over each button, so a tap opens the phone's own picker (iPhone only allows that from the tap itself)
    const photoPicker = (button, text, capture) => {
      const box = h("div", { style: "position:relative;" }, [button]);
      if (t.photoBusy) return box;
      box.appendChild(h("input", {
        type: "file", accept: "image/*", capture: capture ? "environment" : null, "aria-label": text,
        style: "position:absolute;top:0;left:0;width:100%;height:100%;opacity:0;cursor:pointer;z-index:2;border:0;padding:0;margin:0;",
        onchange: (e) => { const f = e.target.files && e.target.files[0]; if (f) choosePhoto(f); },
      }));
      return box;
    };
    add(wrap, label("Photo of the ticket"));
    add(wrap, photoPicker(bigButton(t.photoBusy ? "Processing photo…" : t.photoUrl ? "Retake photo" : "Take photo of ticket", { tone: t.photoUrl ? "default" : "gold", disabled: t.photoBusy, sub: t.photoUrl ? "Photo attached — saves with the transfer" : "Optional" }), "Take photo of ticket", true));
    add(wrap, photoPicker(bigButton("Choose from library", { disabled: t.photoBusy, sub: "Pick an existing photo instead of the camera" }), "Choose from library", false));
    if (t.photoUrl) add(wrap, h("img", { src: t.photoUrl, alt: "Scale ticket photo preview", style: `width:100%;border-radius:10px;border:1px solid ${COLORS.border};` }));
    add(wrap, label("Note"));
    add(wrap, h("input", { "data-field": "notes", placeholder: "optional", value: t.notes, style: inputStyle, oninput: (e) => { t.notes = e.target.value; } }));

    if (t.error) add(wrap, h("div", { "data-role": "transfer-error", style: `font-size:13px;color:${COLORS.danger};` }, t.error));
    if (t.warn) add(wrap, h("div", { "data-role": "transfer-warn", style: `font-size:13px;color:${COLORS.amber};white-space:pre-line;` }, t.warn));
    add(wrap, bigButton(t.warn ? "Save anyway" : "Save transfer", { tone: "gold", onClick: save, disabled: t.saving }));
    add(wrap, linkButton("← Back", () => setState({ screen: "transferTo" })));
    return wrap;
  }

  async function choosePhoto(file) {
    t.photoBusy = true;
    rerender();
    let blob = file;
    try { blob = await compressImage(file); } catch (err) { console.warn("Could not compress photo; using the original", err); }
    if (t.photoUrl) URL.revokeObjectURL(t.photoUrl);
    t.photo = blob;
    t.photoUrl = URL.createObjectURL(blob);
    t.photoBusy = false;
    rerender();
  }

  async function save() {
    if (t.saving || t.photoBusy) return;
    const from = binById(t.fromId), to = binById(t.toId);
    const bu = amountBushels();
    if (!t.crop) { t.error = "Choose the crop."; return rerender(); }
    if (!bu) { t.error = "Enter how much was moved (or the gross and tare weights from the ticket)."; return rerender(); }
    if (!t.warn) {
      const w = [];
      if (num(t.gross) > 0 && num(t.tare) >= 0 && num(t.amount) > 0 && t.unit === "lb" && Math.abs(num(t.gross) - num(t.tare) - num(t.amount)) > 1) w.push(`Gross minus tare is ${fmtNum(num(t.gross) - num(t.tare))} lb, but the amount is ${fmtNum(num(t.amount))} lb.`);
      const lvl = bushelsIn(from);
      if (lvl != null && lvl > 0 && bu > lvl * 1.02) w.push(`${binName(t.fromId)} only shows about ${fmtNum(lvl)} bu in it.`);
      if (from.status && to.status && from.status !== to.status) w.push(`Different status: ${from.name} is ${from.status}, ${to.name} is ${to.status}.`);
      if (to.crop && normCrop(to.crop) !== t.crop) w.push(`${to.name} is set up for ${normCrop(to.crop)}, not ${t.crop}.`);
      if (w.length) { t.warn = w.join("\n") + "\nIf that's right, press Save anyway."; return rerender(); }
    }
    t.saving = true;
    try {
      await queueTransfer({
        workerId: state.worker.id,
        fromBinId: t.fromId,
        toBinId: t.toId,
        crop: t.crop,
        bushels: bu,
        weightLb: num(t.amount) > 0 ? (t.unit === "lb" ? num(t.amount) : null) : ticketNetLb(),
        ticketNumber: t.ticket.trim() || null,
        grossLb: num(t.gross),
        tareLb: num(t.tare),
        moisturePct: num(t.moisture),
        testWeight: num(t.testWeight),
        photo: t.photo || null,
        notes: t.notes.trim() || null,
      });
      t.done = { line: `${binName(t.fromId)} → ${binName(t.toId)}`, note: `${fmtNum(bu, 1)} bu of ${t.crop}. It moves the bushels between the two bins once this phone syncs.` };
      t.warn = ""; t.error = "";
      t.photo = null; t.photoUrl = null;
      setState({ screen: "transferDone" });
      syncSoon();
    } catch (err) {
      console.error("Could not save transfer", err);
      t.error = "Could not save on this phone — try again.";
      rerender();
    } finally {
      t.saving = false;
    }
  }

  function doneScreen() {
    const d = t.done || { line: "", note: "" };
    const wrap = h("div", { style: "display:flex;flex-direction:column;align-items:center;gap:16px;margin-top:20px;" });
    add(wrap,
      h("div", { style: `width:64px;height:64px;border-radius:50%;background:${COLORS.organicDark};color:${COLORS.organic};display:flex;align-items:center;justify-content:center;font-size:32px;` }, "✓"),
      h("div", { style: `${HEAD}font-size:22px;font-weight:700;color:${COLORS.text};` }, "Transfer saved"),
      h("div", { style: `font-size:14px;color:${COLORS.textMuted};text-align:center;` }, d.line),
      d.note ? h("div", { style: `font-size:13px;color:${COLORS.textMuted};text-align:center;max-width:360px;` }, d.note) : null,
      h("div", { style: "width:100%;max-width:360px;" }, [bigButton("Back to home", { tone: "gold", onClick: () => setState({ screen: "home" }) })]),
      linkButton("Another transfer", begin, COLORS.gold));
    return wrap;
  }

  return { begin, screens: { transferFrom: fromScreen, transferTo: toScreen, transferAmount: amountScreen, transferDone: doneScreen } };
}
