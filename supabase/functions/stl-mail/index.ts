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
function anfrageTabelle(a: Rec, mitFotos: string[] = []) {
  const v = etage(a.von_etage, a.von_aufzug), n = etage(a.nach_etage, a.nach_aufzug);
  return `<table style="border-collapse:collapse;width:100%">
${zeile("Art", esc(a.art))}
${zeile("Wunschtermin", (a.wunschdatum ? esc(dDE(a.wunschdatum)) : "offen") + (a.flexibel ? " (flexibel)" : ""))}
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

// ---------------------------------------------------------------- A) Datenbank-Ereignisse
async function ereignis(event: string, r: Rec) {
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
    await sende(await admins(), `Neue Anfrage: ${r.art} – ${k?.name ?? "Kunde"}${r.wunschdatum ? " (" + dDE(r.wunschdatum) + ")" : ""}`,
      rahmen(F, `Neue Anfrage: ${esc(r.art)}`, kontaktKunde + anfrageTabelle(r, fotos) + `<p style="font-size:13px;color:#55705f">Mit „Antworten" schreibst du direkt an den Kunden.</p>`,
        { text: "Im Admin-Bereich öffnen", url: SITE + "#admin-anfragen" }),
      k?.email ? { email: k.email, name: k.name } : undefined);
    await sende(kundeMail, `Ihre Anfrage bei ${F.Firmenname || "STL"} ist eingegangen`,
      rahmen(F, "Vielen Dank für Ihre Anfrage!", anrede(k) +
        `<p>wir haben Ihre Anfrage erhalten und melden uns schnellstmöglich mit einem Angebot. Das Angebot finden Sie dann auch in Ihrem Kundenbereich.</p>` +
        anfrageTabelle(r) + gruss(F), { text: "Zum Kundenbereich", url: SITE + "#konto" }));
    return;
  }

  if (event === "angebot_gesendet") {
    await sende(kundeMail, `Ihr Angebot ${r.nummer} von ${F.Firmenname || "STL"}`,
      rahmen(F, `Ihr Angebot ${esc(r.nummer)}`, anrede(k) +
        `<p>vielen Dank für Ihre Anfrage. Gerne unterbreiten wir Ihnen folgendes Angebot${r.gueltig_bis ? `, gültig bis <b>${dDE(r.gueltig_bis)}</b>` : ""}:</p>` +
        positionen(r) + `<p>Sie können das Angebot bequem in Ihrem Kundenbereich ansehen und mit einem Klick annehmen.</p>` + gruss(F),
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
    return antwort("OK " + event);
  } catch (e) {
    console.error(e);
    const msg = (e as Error).message;
    if (req.headers.get("webhook-signature")) {
      return new Response(JSON.stringify({ error: { http_code: 500, message: msg } }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
    return antwort("Fehler: " + msg, 502);
  }
});
