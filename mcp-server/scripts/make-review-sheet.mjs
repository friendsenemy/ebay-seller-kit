#!/usr/bin/env node
/**
 * Build a single HTML review sheet from an ebay_batch_create_drafts result.
 *
 * Why this exists: eBay does not show unpublished offers in Seller Hub, so a
 * staged batch has no native review surface. Approving twenty listings one at a
 * time in a chat window is slow and error-prone. This turns the whole batch into
 * one page with checkboxes, and outputs the approved offer IDs to paste back.
 *
 * Usage:
 *   node scripts/make-review-sheet.mjs drafts.json [output.html]
 *
 * where drafts.json is the structuredContent from ebay_batch_create_drafts.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const [, , inputPath, outputPath = "batch-review.html"] = process.argv;

if (!inputPath) {
  console.error("Usage: node scripts/make-review-sheet.mjs <drafts.json> [output.html]");
  process.exit(1);
}

let payload;
try {
  payload = JSON.parse(readFileSync(resolve(inputPath), "utf8"));
} catch (err) {
  console.error(`Could not read ${inputPath}: ${err.message}`);
  process.exit(1);
}

const drafts = payload.drafts ?? payload;
if (!Array.isArray(drafts) || drafts.length === 0) {
  console.error("No drafts found in that file. Expected a JSON object with a `drafts` array.");
  process.exit(1);
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const usd = (n) =>
  `$${Number(n ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const riskClass = (r) =>
  r === "high" ? "bad" : r === "elevated" ? "warn" : r === "moderate" ? "mid" : "good";

const scoreClass = (s) => (s >= 80 ? "good" : s >= 60 ? "warn" : "bad");

const rows = drafts
  .map((d, i) => {
    const flags = (d.warnings ?? []).length;
    const risky = d.vero_risk === "high" || d.vero_risk === "elevated";
    return `
  <tr class="row ${risky ? "risky" : ""}" data-offer="${esc(d.offer_id)}" data-sku="${esc(d.sku)}">
    <td class="c"><input type="checkbox" class="pick" ${risky || !d.offer_id ? "" : "checked"}
        ${d.offer_id ? "" : "disabled"} onchange="tally()"></td>
    <td class="n">${i + 1}</td>
    <td><b>${esc(d.sku)}</b><div class="mini">${esc(d.offer_id || "no offer id — creation failed")}</div></td>
    <td class="title">${esc(d.title)}<div class="mini">${esc(d.title).length}/80 chars</div></td>
    <td class="c">${usd(d.price)}</td>
    <td class="c">${d.photos ?? 0}</td>
    <td class="c"><span class="pill ${scoreClass(d.title_score ?? 0)}">${d.title_score ?? 0}</span></td>
    <td class="c"><span class="pill ${riskClass(d.vero_risk)}">${esc(d.vero_risk ?? "—")}</span></td>
    <td>${
      flags
        ? `<details><summary>${flags} flag${flags > 1 ? "s" : ""}</summary><ul>${(d.warnings ?? [])
            .map((w) => `<li>${esc(w)}</li>`)
            .join("")}</ul></details>`
        : '<span class="mini">clean</span>'
    }</td>
  </tr>`;
  })
  .join("");

const risky = drafts.filter((d) => d.vero_risk === "high" || d.vero_risk === "elevated").length;
const weak = drafts.filter((d) => (d.title_score ?? 0) < 60).length;
const failed = drafts.filter((d) => !d.offer_id).length;

const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Batch Review — ${drafts.length} listings</title>
<style>
:root{--bg:#0f1319;--panel:#171d26;--line:#2b3543;--ink:#e9eef5;--dim:#94a3b6;--faint:#697a8d;
--acc:#f0a422;--good:#3ecf8e;--warn:#f5b942;--bad:#f2616b;--mid:#5aa9f5;
--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
header{background:linear-gradient(135deg,#1c2431,#12171f);border-bottom:1px solid var(--line);padding:24px 26px}
h1{margin:0 0 6px;font-size:23px}h1 span{color:var(--acc)}
.sub{color:var(--dim);font-size:14px;margin:0}
main{padding:22px 26px 90px;max-width:1500px;margin:0 auto}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:20px}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px}
.stat .k{font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:var(--faint)}
.stat .v{font-size:26px;font-weight:800;font-family:var(--mono)}
.stat .v.good{color:var(--good)}.stat .v.warn{color:var(--warn)}.stat .v.bad{color:var(--bad)}
.note{background:rgba(242,97,107,.08);border-left:3px solid var(--bad);padding:12px 15px;border-radius:0 8px 8px 0;margin:0 0 18px;font-size:13.5px;color:var(--dim)}
.note b{color:var(--ink)}
.bar{display:flex;gap:9px;flex-wrap:wrap;margin-bottom:14px}
button{background:var(--acc);color:#12161d;border:none;border-radius:7px;padding:9px 15px;font-weight:700;cursor:pointer;font-size:13.5px;font-family:inherit}
button:hover{background:#ffd27a}
button.ghost{background:transparent;border:1px solid var(--line);color:var(--dim)}
button.ghost:hover{border-color:var(--acc);color:var(--acc)}
table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden;font-size:13.5px}
th{text-align:left;padding:11px 9px;background:#1e2632;border-bottom:1px solid var(--line);font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--dim)}
td{padding:11px 9px;border-bottom:1px solid #1c232d;vertical-align:top}
tr.row:hover td{background:#1a212b}
tr.risky td{background:rgba(242,97,107,.06)}
td.c{text-align:center}td.n{color:var(--faint);font-family:var(--mono)}
td.title{max-width:420px}
.mini{font-size:11.5px;color:var(--faint);font-family:var(--mono);margin-top:3px}
.pill{display:inline-block;padding:2px 9px;border-radius:20px;font-size:11px;font-weight:800;text-transform:uppercase}
.pill.good{background:rgba(62,207,142,.16);color:var(--good)}
.pill.warn{background:rgba(245,185,66,.16);color:var(--warn)}
.pill.bad{background:rgba(242,97,107,.16);color:var(--bad)}
.pill.mid{background:rgba(90,169,245,.16);color:var(--mid)}
input[type=checkbox]{width:18px;height:18px;accent-color:var(--good);cursor:pointer}
details summary{cursor:pointer;color:var(--warn);font-size:12.5px}
details ul{margin:6px 0 0;padding-left:16px;color:var(--dim);font-size:12px}
footer{position:fixed;bottom:0;left:0;right:0;background:rgba(15,19,25,.97);backdrop-filter:blur(8px);border-top:1px solid var(--line);padding:13px 26px;display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.count{font-family:var(--mono);font-size:15px}
.count b{color:var(--good);font-size:19px}
textarea{width:100%;background:#0b0f14;border:1px solid var(--line);color:var(--ink);border-radius:8px;padding:12px;font-family:var(--mono);font-size:12.5px;margin-top:12px}
</style></head><body>
<header>
  <h1>Batch <span>Review</span></h1>
  <p class="sub">${drafts.length} staged listings. <b>None are live.</b> Uncheck anything you don't want, then copy the approved IDs at the bottom.</p>
</header>
<main>
  <div class="stats">
    <div class="stat"><div class="k">Staged</div><div class="v">${drafts.length}</div></div>
    <div class="stat"><div class="k">VeRO risk</div><div class="v ${risky ? "bad" : "good"}">${risky}</div></div>
    <div class="stat"><div class="k">Weak titles</div><div class="v ${weak ? "warn" : "good"}">${weak}</div></div>
    <div class="stat"><div class="k">Failed</div><div class="v ${failed ? "bad" : "good"}">${failed}</div></div>
    <div class="stat"><div class="k">Total value</div><div class="v">${usd(
      drafts.reduce((a, d) => a + Number(d.price ?? 0), 0)
    )}</div></div>
  </div>
  ${
    risky
      ? `<p class="note"><b>${risky} listing(s) carry elevated or high VeRO risk and are unchecked by default.</b>
    Reproductions bearing live trademarks are the most-reported listing type in this category, and rights owners
    like Harley-Davidson state they request takedowns without contacting sellers first. Fix them or leave them out.</p>`
      : ""
  }
  <div class="bar">
    <button class="ghost" onclick="all(true)">Check all</button>
    <button class="ghost" onclick="all(false)">Uncheck all</button>
    <button class="ghost" onclick="onlyClean()">Only clean listings</button>
  </div>
  <table>
    <thead><tr><th></th><th>#</th><th>SKU</th><th>Title</th><th>Price</th><th>Photos</th><th>Title</th><th>VeRO</th><th>Flags</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <label style="display:block;margin-top:20px;font-size:12px;color:var(--dim);font-weight:700">APPROVED OFFER IDS — paste these back to publish</label>
  <textarea id="out" rows="4" readonly></textarea>
</main>
<footer>
  <div class="count"><b id="n">0</b> of ${drafts.length} approved</div>
  <div class="count" style="color:var(--dim)">Value: <span id="val">$0.00</span></div>
  <div style="flex:1"></div>
  <button onclick="copyIds()">Copy approved IDs</button>
</footer>
<script>
const PRICES = ${JSON.stringify(drafts.map((d) => Number(d.price ?? 0)))};
function picks(){ return [...document.querySelectorAll('.pick')]; }
function tally(){
  const rows = [...document.querySelectorAll('tr.row')];
  let n=0, val=0; const ids=[];
  rows.forEach((r,i)=>{
    const cb = r.querySelector('.pick');
    if(cb && cb.checked){ n++; val += PRICES[i]||0; ids.push(r.dataset.offer); }
  });
  document.getElementById('n').textContent = n;
  document.getElementById('val').textContent = '$'+val.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  document.getElementById('out').value = ids.length ? JSON.stringify(ids) : '';
}
function all(v){ picks().forEach(c=>{ if(!c.disabled) c.checked=v; }); tally(); }
function onlyClean(){
  [...document.querySelectorAll('tr.row')].forEach(r=>{
    const cb=r.querySelector('.pick'); if(!cb||cb.disabled) return;
    const hasFlags = r.querySelector('details') !== null;
    cb.checked = !r.classList.contains('risky') && !hasFlags;
  });
  tally();
}
function copyIds(){
  const ta=document.getElementById('out');
  if(!ta.value){ alert('Nothing approved yet.'); return; }
  ta.select(); ta.setSelectionRange(0,99999);
  try{ document.execCommand('copy'); }catch(e){}
  window.getSelection().removeAllRanges();
  const b=event.target, t=b.textContent; b.textContent='Copied'; setTimeout(()=>b.textContent=t,1400);
}
tally();
</script></body></html>`;

writeFileSync(resolve(outputPath), html);
console.log(`Wrote ${outputPath} — ${drafts.length} listings, ${risky} flagged for VeRO risk, ${failed} failed.`);
console.log(`Open it, uncheck anything you don't want, copy the approved IDs, and pass them to ebay_batch_publish.`);
