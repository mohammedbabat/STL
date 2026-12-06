// =====================================================================
// STL – Supabase Edge Function "stl-mail"
// Alle E-Mails der Webseite, versendet über Microsoft Graph aus info@sicher-tl.de
//
//  A) Datenbank-Ereignisse (Trigger aus benachrichtigung.sql, Header x-stl-secret):
//     anfrage_neu         → Admins: neue Anfrage   + Kunde: Eingangsbestätigung
//     angebot_gesendet    → Kunde: neues Angebot
//     angebot_angenommen  → Admins: Info           + Kunde: Auftragsbestätigung
//     angebot_abgelehnt   → Admins: Info
//     rechnung_offen      → Kunde: neue Rechnung
//     anfrage_storniert   → Kunde storniert: Admins + Bestätigung an Kunden; Admin storniert: Kunde
//     auftrag_storniert   → Kunde (+ Admins, falls vom Kunden)
//     rechnung_storniert  → Kunde
//  B) Supabase Auth "Send Email Hook" (Header webhook-signature):
//     Registrierung bestätigen, Passwort zurücksetzen, Magic Link, Einladung, E-Mail-Änderung
//
// Secrets (Supabase → Edge Functions → Secrets):
//   (STL_MAIL_SECRET optional – sonst liest die Funktion es selbst aus dem Vault)
//   SEND_EMAIL_HOOK_SECRET   – Wert aus Authentication → Hooks (beginnt mit v1,whsec_)
//   GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET, MAIL_FROM (info@sicher-tl.de)
//   SITE_URL (optional, Standard https://www.sicher-tl.de/)
// SUPABASE_URL und SUPABASE_SERVICE_ROLE_KEY stellt Supabase automatisch bereit.
// Für diese Funktion "Verify JWT" AUSSCHALTEN.
// =====================================================================
import { createClient } from "jsr:@supabase/supabase-js@2";
import { Webhook } from "https://esm.sh/standardwebhooks@1.0.0";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const SUPABASE_URL = env("SUPABASE_URL");
const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const STL_SECRET = env("STL_MAIL_SECRET");
const HOOK_SECRET = env("SEND_EMAIL_HOOK_SECRET");
const TENANT = env("GRAPH_TENANT_ID");
const CLIENT_ID = env("GRAPH_CLIENT_ID");
const CLIENT_SECRET = env("GRAPH_CLIENT_SECRET");
const MAIL_FROM = env("MAIL_FROM");
const SITE = env("SITE_URL", "https://www.sicher-tl.de/");

const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

// ---------------------------------------------------------------- Hilfen
type Rec = Record<string, any>;
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const dDE = (iso?: string | null) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}` : "");
const eur = (n: unknown) => new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(Number(n) || 0);
const etage = (e: string | null, aufzug: boolean) =>
  [e, aufzug ? "mit Aufzug" : (e && e !== "Erdgeschoss" ? "ohne Aufzug" : "")].filter(Boolean).join(", ");
const antwort = (t: string, s = 200) => new Response(t, { status: s, headers: { "Content-Type": "text/plain; charset=utf-8" } });

let tokenCache: { t: string; bis: number } | null = null;
async function graphToken(): Promise<string> {
  if (tokenCache && tokenCache.bis > Date.now() + 60_000) return tokenCache.t;
  const res = await fetch(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }),
  });
  const d = await res.json();
  if (!res.ok || !d.access_token) throw new Error(`Token-Fehler: ${d.error_description ?? res.status}`);
  tokenCache = { t: d.access_token, bis: Date.now() + (d.expires_in ?? 3000) * 1000 };
  return d.access_token;
}

async function sende(an: string[], betreff: string, html: string, antwortAn?: { email: string; name?: string }) {
  const empf = [...new Set(an.filter(Boolean))];
  if (!empf.length) return;
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(MAIL_FROM)}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await graphToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        subject: betreff,
        body: { contentType: "HTML", content: html },
        toRecipients: empf.map((address) => ({ emailAddress: { address } })),
        replyTo: antwortAn?.email ? [{ emailAddress: { address: antwortAn.email, name: antwortAn.name ?? "" } }] : [],
      },
      saveToSentItems: true,
    }),
  });
  if (!res.ok) throw new Error(`Graph sendMail ${res.status}: ${await res.text()}`);
}

async function firma(): Promise<Rec> {
  const { data } = await sb.from("einstellungen").select("wert").eq("schluessel", "firma").maybeSingle();
  return { Firmenname: "STL", Untertitel: "Sicher Transporter Logistik", ...(data?.wert ?? {}) };
}
async function admins(): Promise<string[]> {
  const { data, error } = await sb.from("admin_emails").select("email");
  if (error) throw new Error("admin_emails: " + error.message);
  const liste = (data ?? []).map((r: Rec) => r.email).filter(Boolean);
  if (!liste.length) throw new Error("Keine Admin-Adressen gefunden");
  return liste;
}
async function kunde(id: unknown): Promise<Rec | null> {
  if (!id) return null;
  const { data } = await sb.from("kunden").select("*").eq("id", id).maybeSingle();
  return data;
}

// ---------------------------------------------------------------- Layout
function rahmen(F: Rec, titel: string, inhalt: string, button?: { text: string; url: string }) {
  const kontakt = [F.Telefon ? `Tel. ${esc(F.Telefon)}` : "", F.Email ? esc(F.Email) : "", "www.sicher-tl.de"].filter(Boolean).join(" · ");
  const adresse = [F.Inhaber ? `Inh. ${esc(F.Inhaber)}` : "", esc(F.Strasse), esc([F.PLZ, F.Ort].filter(Boolean).join(" "))].filter(Boolean).join(" · ");
  return `<!doctype html><html lang="de"><body style="margin:0;background:#f1f5f2;font-family:Arial,Helvetica,sans-serif;color:#14231a">
<div style="max-width:620px;margin:0 auto;padding:24px 14px">
<div style="background:#1b5e34;color:#ffffff;padding:18px 24px;border-radius:10px 10px 0 0">
<div style="font-size:24px;font-weight:bold;letter-spacing:1px">${esc(F.Firmenname || "STL")}</div>
<div style="font-size:12px;letter-spacing:2px;opacity:.85">${esc((F.Untertitel || "Sicher Transporter Logistik").toUpperCase())}</div></div>
<div style="background:#ffffff;padding:24px;border-radius:0 0 10px 10px;font-size:15px;line-height:1.55">
<h1 style="font-size:20px;margin:0 0 14px;color:#1b5e34">${titel}</h1>
${inhalt}
${button ? `<div style="margin:24px 0 6px"><a href="${esc(button.url)}" style="background:#1b5e34;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:7px;display:inline-block;font-weight:bold">${esc(button.text)}</a></div>` : ""}
</div>
<div style="font-size:12px;color:#55705f;text-align:center;padding:16px 8px;line-height:1.6">${adresse}<br>${kontakt}</div>
</div></body></html>`;
}
const zeile = (l: string, v: string) =>
  `<tr><td style="padding:5px 14px 5px 0;color:#55705f;vertical-align:top;white-space:nowrap">${l}</td><td style="padding:5px 0;vertical-align:top">${v}</td></tr>`;
function anfrageTabelle(a: Rec, mitFotos: string[] = [], F: Rec = {}) {
  const v = etage(a.von_etage, a.von_aufzug), n = etage(a.nach_etage, a.nach_aufzug);
  const P = preiseMitStandard(F.Preise), um = P.umfang.find((x: Rec) => x.key === a.umfang), fz = P.fahrzeug.find((x: Rec) => x.key === a.fahrzeug);
  return `<table style="border-collapse:collapse;width:100%">
${zeile("Art", esc(a.art))}
${um ? zeile("Umfang", esc(um.label)) : ""}
${fz ? zeile("Fahrzeug", esc(fz.label)) : ""}
${a.umfang ? zeile("Helfer", Number(a.helfer) ? esc(a.helfer) + " zusätzlich" : "keine (nur Fahrer)") : ""}
${zeile("Wunschtermin", (a.wunschdatum ? "<b>" + esc(dDE(a.wunschdatum)) + (a.wunschzeit ? ", " + esc(a.wunschzeit) + " Uhr" : "") + "</b>" : "offen") + (a.flexibel ? " (flexibel)" : ""))}
${zeile("Abholung", esc(a.von_adresse) + (v ? `<br><span style="color:#55705f">${esc(v)}</span>` : ""))}
${zeile("Lieferung", esc(a.nach_adresse) + (n ? `<br><span style="color:#55705f">${esc(n)}</span>` : ""))}
${zeile("Beschreibung", `<span style="white-space:pre-wrap">${esc(a.beschreibung || "–")}</span>`)}
${mitFotos.length ? zeile("Fotos", mitFotos.map((u, i) => `<a href="${esc(u)}">Foto ${i + 1}</a>`).join(" · ") + `<br><span style="color:#55705f;font-size:12px">Links 7 Tage gültig</span>`) : ""}
</table>`;
}
function positionen(d: Rec) {
  const pos: Rec[] = Array.isArray(d.positionen) ? d.positionen : [];
  return `<table style="border-collapse:collapse;width:100%;margin:6px 0">${pos.map((p) =>
    `<tr><td style="padding:6px 0;border-bottom:1px solid #e3ebe5">${esc(p.beschreibung)}${Number(p.menge) !== 1 ? ` <span style="color:#55705f">(${esc(p.menge)} ${esc(p.einheit)})</span>` : ""}</td><td style="padding:6px 0;border-bottom:1px solid #e3ebe5;text-align:right;white-space:nowrap">${eur(Number(p.menge) * Number(p.preis))}</td></tr>`).join("")}
<tr><td style="padding:8px 0;font-weight:bold">Gesamt</td><td style="padding:8px 0;text-align:right;font-weight:bold">${eur(d.brutto)}</td></tr></table>`;
}
const gruss = (F: Rec) => `<p>Mit freundlichen Grüßen<br>${esc(F.Inhaber || F.Firmenname || "STL")}<br>${esc(F.Firmenname || "STL")} – ${esc(F.Untertitel || "Sicher Transporter Logistik")}</p>`;
const anrede = (k: Rec | null) => `<p>Guten Tag${k?.name ? " " + esc(k.name) : ""},</p>`;

/* <preislogik> */
// ===== STL Preislogik (gemeinsam für Webseite und Edge Function) =====
// Diese Datei ist die Quelle. tools/preislogik-einbauen.py kopiert sie in
// index.html und supabase/functions/stl-mail/index.ts (zwischen den Markierungen).
const PREISE_STANDARD = {
  automatisch: true,
  umfang: [
    { key: "teil",         label: "1 Teil (z. B. Waschmaschine, Pakete)",        preis: 59,  std: 1 },
    { key: "moebel_klein", label: "1–3 Möbelstücke (z. B. Sofa, Kommode)",       preis: 99,  std: 1.5 },
    { key: "moebel_gross", label: "Mehrere Möbel (z. B. Schrank, IKEA-Lieferung)", preis: 149, std: 2 },
    { key: "zimmer",       label: "WG-Zimmer / 1-Zimmer-Wohnung",                preis: 299, std: 3 },
    { key: "wohnung2",     label: "2-Zimmer-Wohnung",                            preis: 449, std: 5 },
  ],
  fahrzeug: [
    { key: "sprinter", label: "Sprinter (Kastenwagen)",                 aufpreis: 0 },
    { key: "koffer",   label: "Koffer-Transporter mit Hebebühne",       aufpreis: 10 },
  ],
  helfer_max: 3,
  helfer_std: 25,        // € pro Helfer und Stunde
  km_frei: 15,           // Strecke Abholung → Lieferung inklusive
  km_preis: 1.0,         // € pro weiteren km
  anfahrt_frei: 20,      // Anfahrt ab Firmensitz zur Abholung inklusive
  anfahrt_preis: 0.5,    // € pro weiteren km Anfahrt
  km_max: 150,           // darüber: kein automatisches Angebot
  etage: 15,             // € pro Etage ohne Aufzug (je Adresse)
  wochenende: 20,        // % Zuschlag Samstag/Sonntag
  rabatt_online: 5,      // % immer (Online-Buchung)
  rabatt_neukunde: 10,   // % erstes Angebot
  rabatt_treue: 10,      // % Treuekunde
  treue_ab: 2,           // ab so vielen angenommenen Angeboten
  aktion_name: "Neujahrs-Angebot",
  aktion_rabatt: 15,     // %
  aktion_von: "01-01",   // MM-TT
  aktion_bis: "01-31",
};

function preiseMitStandard(p) {
  const s = PREISE_STANDARD, x = p || {};
  const out = { ...s, ...x };
  out.umfang = Array.isArray(x.umfang) && x.umfang.length ? x.umfang : s.umfang;
  out.fahrzeug = Array.isArray(x.fahrzeug) && x.fahrzeug.length ? x.fahrzeug : s.fahrzeug;
  return out;
}

function etagenZahl(etage, aufzug) {
  if (aufzug || !etage || etage === "Erdgeschoss") return 0;
  if (etage === "Keller") return 1;
  const n = parseInt(String(etage), 10);
  return isNaN(n) ? 0 : Math.min(n, 6);
}

const rund2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const eurText = (n) => (Math.round(n * 100) / 100).toFixed(2).replace(".", ",") + " €";

// Bester Rabatt (nicht addiert). ctx: { heute:'YYYY-MM-DD', neukunde:bool, angenommen:Zahl }
function rabattFuer(P, ctx) {
  const liste = [];
  if (Number(P.rabatt_online) > 0) liste.push({ name: "Online-Rabatt", prozent: Number(P.rabatt_online) });
  if (ctx.neukunde && Number(P.rabatt_neukunde) > 0) liste.push({ name: "Willkommens-Rabatt (erstes Angebot)", prozent: Number(P.rabatt_neukunde) });
  if ((ctx.angenommen || 0) >= Number(P.treue_ab || 99) && Number(P.rabatt_treue) > 0) liste.push({ name: "Treue-Rabatt", prozent: Number(P.rabatt_treue) });
  const md = String(ctx.heute || "").slice(5, 10);
  if (Number(P.aktion_rabatt) > 0 && P.aktion_von && P.aktion_bis && md) {
    const im = P.aktion_von <= P.aktion_bis ? (md >= P.aktion_von && md <= P.aktion_bis) : (md >= P.aktion_von || md <= P.aktion_bis);
    if (im) liste.push({ name: P.aktion_name || "Aktion", prozent: Number(P.aktion_rabatt) });
  }
  liste.sort((a, b) => b.prozent - a.prozent);
  return liste[0] || null;
}

// a: Anfrage; ctx: { km_strecke, km_anfahrt, heute, neukunde, angenommen }
// km_* dürfen null sein (dann ohne Kilometer = Richtpreis)
function berechneAngebot(Pin, a, ctx) {
  const P = preiseMitStandard(Pin), pos = [], hinweise = [];
  const u = P.umfang.find((x) => x.key === a.umfang);
  if (!u) return { ok: false, grund: "Kein Umfang angegeben", positionen: [], summe: 0 };
  pos.push({ beschreibung: `${a.art || "Transport"}: ${u.label} – Festpreis inkl. Fahrer, Be- und Entladen`, menge: 1, einheit: "Pauschal", preis: Number(u.preis) });

  const f = P.fahrzeug.find((x) => x.key === a.fahrzeug) || P.fahrzeug[0];
  if (f && Number(f.aufpreis) > 0) pos.push({ beschreibung: `Fahrzeug: ${f.label}`, menge: 1, einheit: "Pauschal", preis: Number(f.aufpreis) });

  const helfer = Math.max(0, Math.min(Number(a.helfer) || 0, Number(P.helfer_max) || 3));
  if (helfer > 0) {
    const std = Number(u.std) || 1;
    pos.push({ beschreibung: `Zusätzliche Tragehilfe: ${helfer} Helfer × ca. ${String(std).replace(".", ",")} Std.`, menge: rund2(helfer * std), einheit: "Std.", preis: Number(P.helfer_std) });
  }

  if (ctx.km_strecke != null) {
    const km = Math.round(ctx.km_strecke), extra = km - Number(P.km_frei);
    if (extra > 0) pos.push({ beschreibung: `Strecke Abholung → Lieferung ca. ${km} km (davon ${P.km_frei} km inklusive)`, menge: extra, einheit: "km", preis: Number(P.km_preis) });
  }
  if (ctx.km_anfahrt != null) {
    const km = Math.round(ctx.km_anfahrt), extra = km - Number(P.anfahrt_frei);
    if (extra > 0) pos.push({ beschreibung: `Anfahrt zur Abholung ca. ${km} km (davon ${P.anfahrt_frei} km inklusive)`, menge: extra, einheit: "km", preis: Number(P.anfahrt_preis) });
  }

  const ev = etagenZahl(a.von_etage, a.von_aufzug), en = etagenZahl(a.nach_etage, a.nach_aufzug);
  if (ev + en > 0) {
    const t = [ev ? `Abholung ${a.von_etage}` : "", en ? `Lieferung ${a.nach_etage}` : ""].filter(Boolean).join(", ");
    pos.push({ beschreibung: `Etagenzuschlag ohne Aufzug (${t})`, menge: ev + en, einheit: "Etage", preis: Number(P.etage) });
  }

  let summe = pos.reduce((s, p) => s + rund2(p.menge * p.preis), 0);
  if (a.wunschdatum && Number(P.wochenende) > 0) {
    const tag = new Date(a.wunschdatum + "T12:00:00Z").getUTCDay();
    if (tag === 0 || tag === 6) {
      const z = rund2(summe * Number(P.wochenende) / 100);
      pos.push({ beschreibung: `Wochenendzuschlag ${P.wochenende} % (${tag === 6 ? "Samstag" : "Sonntag"})`, menge: 1, einheit: "Pauschal", preis: z });
      summe += z;
    }
  }
  const r = rabattFuer(P, ctx);
  if (r) {
    const minus = rund2(summe * r.prozent / 100);
    pos.push({ beschreibung: `${r.name} ${r.prozent} %`, menge: 1, einheit: "Pauschal", preis: -minus });
    summe -= minus;
  }
  if (ctx.km_strecke != null && ctx.km_strecke > Number(P.km_max)) hinweise.push(`Strecke über ${P.km_max} km`);
  if (ctx.km_anfahrt != null && ctx.km_anfahrt > Number(P.km_max)) hinweise.push(`Anfahrt über ${P.km_max} km`);
  return { ok: hinweise.length === 0, grund: hinweise.join(", "), positionen: pos, summe: rund2(summe), rabatt: r };
}
// ===== Ende Preislogik =====
/* </preislogik> */

// ---------------------------------------------------------------- Automatisches Angebot
// Entfernungen: OpenStreetMap (Nominatim für Adressen, OSRM für die Fahrstrecke).
const UA = { "User-Agent": "STL-Webseite/1.0 (info@sicher-tl.de)", "Accept-Language": "de" };
const warte = (ms: number) => new Promise((r) => setTimeout(r, ms));
const geoCache = new Map<string, [number, number] | null>();
const geoLog: string[] = [];
async function geocode(adr: string): Promise<[number, number] | null> {
  const q = String(adr || "").trim();
  if (q.length < 4) return null;
  if (geoCache.has(q)) return geoCache.get(q)!;
  let p: [number, number] | null = null;
  // 1) Photon (OpenStreetMap, ohne Schlüssel)
  try {
    const res = await fetch(`https://photon.komoot.io/api/?limit=1&lang=de&lat=50.8&lon=7.15&q=${encodeURIComponent(q)}`, { headers: UA });
    if (res.ok) {
      const d = await res.json();
      const f = d?.features?.[0];
      if (f && f.properties?.countrycode === "DE") p = [Number(f.geometry.coordinates[0]), Number(f.geometry.coordinates[1])];
    } else geoLog.push("photon " + res.status);
  } catch (e) { geoLog.push("photon " + (e as Error).message); }
  // 2) Nominatim als Ausweichlösung (höchstens 1 Anfrage pro Sekunde)
  if (!p) {
    try {
      await warte(1100);
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=de&q=${encodeURIComponent(q)}`, { headers: UA });
      if (res.ok) { const d = await res.json(); if (d?.[0]) p = [Number(d[0].lon), Number(d[0].lat)]; }
      else geoLog.push("nominatim " + res.status);
    } catch (e) { geoLog.push("nominatim " + (e as Error).message); }
  }
  if (p) geoCache.set(q, p);
  return p;
}
function luftlinieKm(a: [number, number], b: [number, number]): number {
  const R = 6371, rad = (x: number) => x * Math.PI / 180;
  const dLat = rad(b[1] - a[1]), dLon = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
async function strasseKm(a: [number, number], b: [number, number]): Promise<number | null> {
  try {
    const res = await fetch(`https://router.project-osrm.org/route/v1/driving/${a[0]},${a[1]};${b[0]},${b[1]}?overview=false`, { headers: UA });
    if (res.ok) {
      const d = await res.json();
      const m = d?.routes?.[0]?.distance;
      if (typeof m === "number") return m / 1000;
    } else geoLog.push("osrm " + res.status);
  } catch (e) { geoLog.push("osrm " + (e as Error).message); }
  // Ausweichlösung: Luftlinie × 1,3 (typischer Umwegfaktor Straße)
  return Math.round(luftlinieKm(a, b) * 1.3 * 10) / 10;
}
const heuteBerlin = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());
const plusTage = (iso: string, n: number) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
async function naechsteAngebotsNummer(F: Rec, heute: string): Promise<string> {
  const base = `${F.PraefixAngebot || "AN"}-${heute.slice(0, 4)}-`;
  const { data } = await sb.from("angebote").select("nummer").like("nummer", base + "%");
  let max = 0;
  (data ?? []).forEach((x: Rec) => { const n = parseInt(String(x.nummer).slice(base.length), 10); if (n > max) max = n; });
  return base + String(max + 1).padStart(4, "0");
}

async function autoAngebot(F: Rec, a: Rec): Promise<{ angebot?: Rec; grund?: string }> {
  const P = preiseMitStandard(F.Preise);
  if (!P.automatisch) return { grund: "automatische Angebote sind ausgeschaltet" };
  if (!a.umfang) return { grund: "kein Umfang angegeben" };
  if (!a.kunde_id) return { grund: "kein Kunde zugeordnet" };
  // Entfernung: kommt aus dem Browser des Kunden (Adressdienste sperren Server-Anfragen);
  // Plausibilitätsprüfung über die mitgeschickten Koordinaten.
  const geo = (t: unknown): [number, number] | null => {
    const m = String(t || "").split(",").map(Number);
    return m.length === 2 && m.every((x) => isFinite(x)) ? [m[1], m[0]] : null; // gespeichert als "lat,lon"
  };
  let kmS: number | null = a.km_strecke != null ? Number(a.km_strecke) : null;
  let kmA: number | null = a.km_anfahrt != null ? Number(a.km_anfahrt) : null;
  const gV = geo(a.von_geo), gN = geo(a.nach_geo);
  if (kmS != null && gV && gN) {
    const luft = luftlinieKm(gV, gN);
    if (kmS < luft * 0.95 || kmS > luft * 3 + 10) return { grund: `Entfernung unplausibel (${Math.round(kmS)} km bei ${Math.round(luft)} km Luftlinie)` };
    const sitzGeo = geo(P.sitz_geo) || [7.1557, 50.8156]; // Troisdorf
    const luftA = luftlinieKm(sitzGeo, gV);
    if (kmA == null || kmA < luftA * 0.9) kmA = Math.round(luftA * 1.3 * 10) / 10;
  } else {
    // Ausweichlösung: selbst suchen (klappt nur, wenn die Dienste den Server nicht sperren)
    const sitz = [F.Strasse, [F.PLZ, F.Ort].filter(Boolean).join(" ")].filter(Boolean).join(", ") || "Troisdorf";
    const pV = await geocode(a.von_adresse);
    if (!pV) return { grund: `Abholadresse nicht gefunden („${a.von_adresse}“)` };
    const pN = await geocode(a.nach_adresse);
    if (!pN) return { grund: `Lieferadresse nicht gefunden („${a.nach_adresse}“)` };
    const pS = await geocode(sitz);
    kmS = await strasseKm(pV, pN);
    if (kmS == null) return { grund: "Fahrstrecke konnte nicht berechnet werden" };
    kmA = pS ? await strasseKm(pS, pV) : null;
  }

  const { data: alt } = await sb.from("angebote").select("status").eq("kunde_id", a.kunde_id);
  const neukunde = !(alt ?? []).length;
  const angenommen = (alt ?? []).filter((x: Rec) => x.status === "Angenommen").length;
  const heute = heuteBerlin();
  const r = berechneAngebot(P, a, { km_strecke: kmS, km_anfahrt: kmA, heute, neukunde, angenommen });
  if (!r.ok) return { grund: r.grund };

  const satz = F.Kleinunternehmer === false ? Number(F.UstSatz) || 19 : 0;
  const netto = rund2(r.positionen.reduce((s: number, p: Rec) => s + rund2(p.menge * p.preis), 0));
  const steuer = rund2(netto * satz / 100);
  let gueltig = plusTage(heute, Number(F.AngebotGueltig) || 14);
  if (a.wunschdatum && a.wunschdatum >= heute && a.wunschdatum < gueltig) gueltig = a.wunschdatum;
  const notizen = (a.wunschdatum ? `Ihr Wunschtermin: ${dDE(a.wunschdatum)}${a.wunschzeit ? " um " + a.wunschzeit + " Uhr" : ""} – er ist für Sie reserviert, solange das Angebot gültig ist. ` : "") +
    "Dieses Angebot wurde automatisch auf Grundlage Ihrer Angaben berechnet (Entfernung laut Routenplaner). " +
    "Weicht der tatsächliche Umfang deutlich ab, stimmen wir den Preis vor dem Transport mit Ihnen ab.";
  for (let versuch = 0; versuch < 3; versuch++) {
    const nummer = await naechsteAngebotsNummer(F, heute);
    const { data, error } = await sb.from("angebote").insert({
      nummer, kunde_id: a.kunde_id, anfrage_id: a.id, datum: heute, gueltig_bis: gueltig, status: "Gesendet",
      positionen: r.positionen, steuersatz: satz, netto, steuer, brutto: rund2(netto + steuer), notizen,
    }).select().single();
    if (!error) {
      await sb.from("anfragen").update({ status: "Angebot gesendet" }).eq("id", a.id);
      return { angebot: { ...data, km_strecke: Math.round(kmS), km_anfahrt: kmA == null ? null : Math.round(kmA), rabatt: r.rabatt } };
    }
    if (!/duplicate|unique/i.test(error.message)) return { grund: "Speichern fehlgeschlagen: " + error.message };
  }
  return { grund: "Angebotsnummer konnte nicht vergeben werden" };
}

// ---------------------------------------------------------------- A) Datenbank-Ereignisse
let letzteInfo = "";
async function ereignis(event: string, r: Rec) {
  letzteInfo = "";
  const F = await firma();
  const k = await kunde(r.kunde_id);
  const kundeMail = k?.email ? [k.email] : [];
  const kontaktKunde = k ? `<table style="border-collapse:collapse;width:100%;margin-bottom:10px">
${zeile("Kunde", `<b>${esc(k.name)}</b>`)}${zeile("Telefon", k.telefon ? `<a href="tel:${esc(String(k.telefon).replace(/\s/g, ""))}">${esc(k.telefon)}</a>` : "–")}${zeile("E-Mail", k.email ? `<a href="mailto:${esc(k.email)}">${esc(k.email)}</a>` : "–")}</table>` : "";

  if (event === "anfrage_neu") {
    let fotos: string[] = [];
    if (r.fotos?.length) {
      const { data } = await sb.storage.from("fotos").createSignedUrls(r.fotos, 60 * 60 * 24 * 7);
      fotos = (data ?? []).map((d: Rec) => d.signedUrl).filter(Boolean);
    }
    let auto: { angebot?: Rec; grund?: string } = {};
    geoLog.length = 0;
    try { auto = await autoAngebot(F, r); } catch (e) { auto = { grund: "Fehler: " + (e as Error).message }; }
    letzteInfo = auto.angebot ? `Angebot ${auto.angebot.nummer} ${auto.angebot.brutto}` : `kein Angebot: ${auto.grund}${geoLog.length ? " [" + geoLog.join("; ") + "]" : ""}`;
    console.log("auto-angebot:", letzteInfo);
    const autoInfo = auto.angebot
      ? `<p style="background:#e9f6ee;border:1px solid #bfe2cc;border-radius:8px;padding:10px 12px"><b>✅ Automatisches Angebot ${esc(auto.angebot.nummer)} über ${eur(auto.angebot.brutto)}</b> wurde an den Kunden gesendet.<br>` +
        `<span style="font-size:13px;color:#55705f">Strecke ca. ${esc(auto.angebot.km_strecke)} km${auto.angebot.km_anfahrt != null ? `, Anfahrt ca. ${esc(auto.angebot.km_anfahrt)} km` : ""}${auto.angebot.rabatt ? `, ${esc(auto.angebot.rabatt.name)} ${esc(auto.angebot.rabatt.prozent)} %` : ""}. Bitte kurz prüfen – im Admin-Bereich kannst du es ändern.</span></p>` + positionen(auto.angebot)
      : `<p style="background:#fff6e5;border:1px solid #f0d49a;border-radius:8px;padding:10px 12px"><b>⚠️ Kein automatisches Angebot:</b> ${esc(auto.grund || "unbekannt")}.<br><span style="font-size:13px">Bitte das Angebot im Admin-Bereich selbst erstellen.</span></p>`;
    await sende(await admins(), `Neue Anfrage: ${r.art} – ${k?.name ?? "Kunde"}${r.wunschdatum ? " (" + dDE(r.wunschdatum) + (r.wunschzeit ? " " + r.wunschzeit : "") + ")" : ""}${auto.angebot ? " – Angebot " + eur(auto.angebot.brutto) + " gesendet" : ""}`,
      rahmen(F, `Neue Anfrage: ${esc(r.art)}`, autoInfo + kontaktKunde + anfrageTabelle(r, fotos, F) + `<p style="font-size:13px;color:#55705f">Mit „Antworten" schreibst du direkt an den Kunden.</p>`,
        { text: "Im Admin-Bereich öffnen", url: SITE + (auto.angebot ? "#admin-angebote" : "#admin-anfragen") }),
      k?.email ? { email: k.email, name: k.name } : undefined);
    if (auto.angebot) return; // Kunde bekommt direkt die Angebotsmail
    await sende(kundeMail, `Ihre Anfrage bei ${F.Firmenname || "STL"} ist eingegangen`,
      rahmen(F, "Vielen Dank für Ihre Anfrage!", anrede(k) +
        `<p>wir haben Ihre Anfrage erhalten und melden uns schnellstmöglich mit einem Angebot. Das Angebot finden Sie dann auch in Ihrem Kundenbereich.</p>` +
        anfrageTabelle(r, [], F) + gruss(F), { text: "Zum Kundenbereich", url: SITE + "#konto" }));
    return;
  }

  if (event === "angebot_gesendet") {
    await sende(kundeMail, `Ihr Angebot ${r.nummer} von ${F.Firmenname || "STL"}`,
      rahmen(F, `Ihr Angebot ${esc(r.nummer)}`, anrede(k) +
        `<p>vielen Dank für Ihre Anfrage. Gerne unterbreiten wir Ihnen folgendes Angebot${r.gueltig_bis ? `, gültig bis <b>${dDE(r.gueltig_bis)}</b>` : ""}:</p>` +
        positionen(r) + (r.notizen ? `<p style="font-size:13px;color:#55705f">${esc(r.notizen)}</p>` : "") +
        `<p>Sie können das Angebot bequem in Ihrem Kundenbereich ansehen und mit einem Klick annehmen.</p>` + gruss(F),
        { text: "Angebot ansehen & annehmen", url: SITE + "#konto-angebote" }));
    return;
  }

  if (event === "angebot_angenommen" || event === "angebot_abgelehnt") {
    const ja = event === "angebot_angenommen";
    await sende(await admins(), `Angebot ${r.nummer} ${ja ? "ANGENOMMEN" : "abgelehnt"} – ${k?.name ?? "Kunde"}`,
      rahmen(F, `Angebot ${esc(r.nummer)} wurde ${ja ? "angenommen" : "abgelehnt"}`, kontaktKunde + positionen(r) +
        (ja ? `<p>Bitte Termin mit dem Kunden abstimmen und den Auftrag anlegen.</p>` : ""),
        { text: "Im Admin-Bereich öffnen", url: SITE + "#admin-angebote" }),
      k?.email ? { email: k.email, name: k.name } : undefined);
    if (ja) {
      await sende(kundeMail, `Auftragsbestätigung – Angebot ${r.nummer}`,
        rahmen(F, "Vielen Dank für Ihren Auftrag!", anrede(k) +
          `<p>Sie haben unser Angebot <b>${esc(r.nummer)}</b> angenommen. Wir melden uns in Kürze, um den genauen Termin mit Ihnen abzustimmen.</p>` +
          positionen(r) + gruss(F), { text: "Zum Kundenbereich", url: SITE + "#konto" }));
    }
    return;
  }

  if (event === "rechnung_offen") {
    await sende(kundeMail, `Ihre Rechnung ${r.nummer} von ${F.Firmenname || "STL"}`,
      rahmen(F, `Ihre Rechnung ${esc(r.nummer)}`, anrede(k) +
        `<p>vielen Dank für Ihren Auftrag. Anbei die Übersicht Ihrer Rechnung über <b>${eur(r.brutto)}</b>${r.faellig ? `, zahlbar bis <b>${dDE(r.faellig)}</b>` : ""}.</p>` +
        positionen(r) +
        (F.IBAN ? `<p>Bitte überweisen Sie den Betrag unter Angabe der Rechnungsnummer <b>${esc(r.nummer)}</b> auf folgendes Konto:<br>${esc(F.Inhaber || F.Firmenname)}<br>IBAN ${esc(F.IBAN)}${F.BIC ? "<br>BIC " + esc(F.BIC) : ""}</p>` : "") +
        `<p>Die vollständige Rechnung als PDF finden Sie in Ihrem Kundenbereich.</p>` + gruss(F),
        { text: "Rechnung ansehen", url: SITE + "#konto-rechnungen" }));
    return;
  }
  if (event === "anfrage_storniert") {
    const datum = r.wunschdatum ? ` vom ${dDE(r.wunschdatum)}` : "";
    if (r.storniert_durch === "kunde") {
      await sende(await admins(), `Anfrage STORNIERT: ${r.art}${datum} – ${k?.name ?? "Kunde"}`,
        rahmen(F, `Der Kunde hat seine Anfrage storniert`, kontaktKunde + anfrageTabelle(r),
          { text: "Im Admin-Bereich öffnen", url: SITE + "#admin-anfragen" }),
        k?.email ? { email: k.email, name: k.name } : undefined);
      await sende(kundeMail, `Ihre Anfrage wurde storniert`,
        rahmen(F, "Ihre Anfrage wurde storniert", anrede(k) +
          `<p>hiermit bestätigen wir die Stornierung Ihrer Anfrage. Es entstehen Ihnen keine Kosten.</p>` +
          anfrageTabelle(r) + `<p>Sie können jederzeit eine neue Anfrage stellen.</p>` + gruss(F),
          { text: "Neue Anfrage stellen", url: SITE + "#anfrage" }));
    } else {
      await sende(kundeMail, `Ihre Anfrage bei ${F.Firmenname || "STL"} wurde storniert`,
        rahmen(F, "Ihre Anfrage wurde storniert", anrede(k) +
          `<p>leider müssen wir Ihnen mitteilen, dass wir Ihre Anfrage storniert haben. Bei Fragen melden Sie sich gerne bei uns – antworten Sie einfach auf diese E-Mail.</p>` +
          anfrageTabelle(r) + gruss(F), { text: "Zum Kundenbereich", url: SITE + "#konto" }));
    }
    return;
  }

  if (event === "auftrag_storniert") {
    const tabelle = `<table style="border-collapse:collapse;width:100%">
${zeile("Auftrag", esc(r.titel))}${zeile("Termin", esc(dDE(r.datum)))}
${r.von ? zeile("Abholung", esc(r.von)) : ""}${r.nach ? zeile("Lieferung", esc(r.nach)) : ""}</table>`;
    if (r.storniert_durch === "kunde") {
      await sende(await admins(), `Auftrag STORNIERT: ${r.titel} (${dDE(r.datum)})`,
        rahmen(F, "Auftrag storniert", kontaktKunde + tabelle, { text: "Im Admin-Bereich öffnen", url: SITE + "#admin-auftraege" }));
    }
    await sende(kundeMail, `Ihr Auftrag am ${dDE(r.datum)} wurde storniert`,
      rahmen(F, "Ihr Auftrag wurde storniert", anrede(k) +
        `<p>hiermit teilen wir Ihnen mit, dass der folgende Auftrag storniert wurde. Bei Fragen antworten Sie einfach auf diese E-Mail.</p>` +
        tabelle + gruss(F), { text: "Zum Kundenbereich", url: SITE + "#konto" }));
    return;
  }

  if (event === "rechnung_storniert") {
    await sende(kundeMail, `Stornierung Ihrer Rechnung ${r.nummer}`,
      rahmen(F, `Rechnung ${esc(r.nummer)} storniert`, anrede(k) +
        `<p>die Rechnung <b>${esc(r.nummer)}</b> über <b>${eur(r.brutto)}</b> wurde storniert und ist damit ungültig. Bitte überweisen Sie diesen Betrag nicht. Falls Sie bereits bezahlt haben, melden Sie sich bitte bei uns.</p>` +
        gruss(F), { text: "Zum Kundenbereich", url: SITE + "#konto-rechnungen" }));
    return;
  }

  throw new Error("Unbekanntes Ereignis: " + event);
}

// ---------------------------------------------------------------- B) Auth-Mails
async function authMail(payload: Rec) {
  const F = await firma();
  const user = payload.user ?? {};
  const d = payload.email_data ?? {};
  const typ: string = d.email_action_type;
  const redirect = d.redirect_to || SITE;
  const link = (hash: string, t: string) =>
    `${SUPABASE_URL}/auth/v1/verify?token=${encodeURIComponent(hash)}&type=${encodeURIComponent(t)}&redirect_to=${encodeURIComponent(redirect)}`;
  const name = user.user_metadata?.name;
  const hallo = `<p>Guten Tag${name ? " " + esc(name) : ""},</p>`;
  const hinweis = `<p style="font-size:13px;color:#55705f">Falls der Button nicht funktioniert, kopieren Sie diesen Link in Ihren Browser:<br><span style="word-break:break-all">`;

  const texte: Record<string, { betreff: string; titel: string; text: string; button: string; t: string }> = {
    signup: { betreff: `Bitte bestätigen Sie Ihre E-Mail-Adresse – ${F.Firmenname || "STL"}`, titel: "Willkommen bei STL!", text: "vielen Dank für Ihre Registrierung. Bitte bestätigen Sie Ihre E-Mail-Adresse, damit Sie Anfragen stellen und Angebote annehmen können.", button: "E-Mail-Adresse bestätigen", t: "signup" },
    recovery: { betreff: `Passwort zurücksetzen – ${F.Firmenname || "STL"}`, titel: "Neues Passwort festlegen", text: "Sie haben angefordert, Ihr Passwort zurückzusetzen. Klicken Sie auf den Button, um ein neues Passwort festzulegen. Wenn Sie das nicht waren, können Sie diese E-Mail ignorieren.", button: "Neues Passwort festlegen", t: "recovery" },
    magiclink: { betreff: `Ihr Anmeldelink – ${F.Firmenname || "STL"}`, titel: "Anmelden", text: "Mit dem folgenden Button melden Sie sich direkt an.", button: "Jetzt anmelden", t: "magiclink" },
    invite: { betreff: `Einladung – ${F.Firmenname || "STL"}`, titel: "Sie wurden eingeladen", text: "Sie wurden zum Kundenbereich eingeladen. Klicken Sie auf den Button, um Ihr Konto zu aktivieren.", button: "Einladung annehmen", t: "invite" },
    email_change: { betreff: `E-Mail-Adresse ändern – ${F.Firmenname || "STL"}`, titel: "Neue E-Mail-Adresse bestätigen", text: "Bitte bestätigen Sie die Änderung Ihrer E-Mail-Adresse.", button: "Änderung bestätigen", t: "email_change" },
  };
  const c = texte[typ];
  if (!c) {
    // z. B. reauthentication: nur Code
    await sende([user.email], `Ihr Bestätigungscode – ${F.Firmenname || "STL"}`, rahmen(F, "Ihr Bestätigungscode", hallo + `<p>Ihr Code lautet: <b style="font-size:20px;letter-spacing:3px">${esc(d.token)}</b></p>` + gruss(F)));
    return;
  }
  if (typ === "email_change" && user.new_email) {
    const u = link(d.token_hash_new || d.token_hash, "email_change");
    await sende([user.new_email], c.betreff, rahmen(F, c.titel, hallo + `<p>${c.text}</p>` + hinweis + `${esc(u)}</span></p>` + gruss(F), { text: c.button, url: u }));
    if (d.token_hash_new && d.token_hash) {
      const u2 = link(d.token_hash, "email_change");
      await sende([user.email], c.betreff, rahmen(F, c.titel, hallo + `<p>${c.text}</p>` + hinweis + `${esc(u2)}</span></p>` + gruss(F), { text: c.button, url: u2 }));
    }
    return;
  }
  const url = link(d.token_hash, c.t);
  await sende([user.email], c.betreff, rahmen(F, c.titel, hallo + `<p>${c.text}</p>` + hinweis + `${esc(url)}</span></p>` + gruss(F), { text: c.button, url }));
}

let secretCache = STL_SECRET;
async function stlSecret(): Promise<string> {
  if (secretCache) return secretCache;
  const { data, error } = await sb.rpc("stl_mail_secret");
  if (error) throw new Error("Vault: " + error.message);
  secretCache = data ?? "";
  return secretCache;
}

// ---------------------------------------------------------------- Server
Deno.serve(async (req) => {
  if (req.method !== "POST") return antwort("Method not allowed", 405);
  if (!TENANT || !CLIENT_ID || !CLIENT_SECRET || !MAIL_FROM) return antwort("Mail-Secrets fehlen", 500);
  const text = await req.text();

  try {
    // B) Supabase Auth Send Email Hook
    if (req.headers.get("webhook-signature")) {
      if (!HOOK_SECRET) return antwort("SEND_EMAIL_HOOK_SECRET fehlt", 500);
      const wh = new Webhook(HOOK_SECRET.replace("v1,whsec_", ""));
      const payload = wh.verify(text, Object.fromEntries(req.headers)) as Rec;
      await authMail(payload);
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    // A) Datenbank-Ereignis
    const geheim = await stlSecret();
    if (!geheim || req.headers.get("x-stl-secret") !== geheim) return antwort("Unauthorized", 401);
    const { event, record } = JSON.parse(text);
    if (!event || !record) return antwort("Ungültige Daten", 400);
    await ereignis(event, record);
    return antwort("OK " + event + (letzteInfo ? " – " + letzteInfo : ""));
  } catch (e) {
    console.error(e);
    const msg = (e as Error).message;
    if (req.headers.get("webhook-signature")) {
      return new Response(JSON.stringify({ error: { http_code: 500, message: msg } }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
    return antwort("Fehler: " + msg, 502);
  }
});
