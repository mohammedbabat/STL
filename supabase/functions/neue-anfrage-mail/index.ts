// =====================================================================
// STL – Supabase Edge Function "neue-anfrage-mail"
// Schickt bei jeder neuen Kundenanfrage eine E-Mail an alle Admins
// (Adressen aus der Tabelle public.admin_emails) über Microsoft Graph.
//
// Benötigte Secrets (Supabase → Edge Functions → Secrets):
//   ANFRAGE_WEBHOOK_SECRET  – derselbe Wert wie im Vault (siehe benachrichtigung.sql)
//   GRAPH_TENANT_ID         – Tenant-ID von sicher-tl.de
//   GRAPH_CLIENT_ID         – Anwendungs-ID der App "STL Webseite Mailversand"
//   GRAPH_CLIENT_SECRET     – geheimer Clientschlüssel dieser App
//   MAIL_FROM               – Absender-Postfach, z. B. info@sicher-tl.de
//   SITE_URL (optional)     – Standard: https://www.sicher-tl.de/
// SUPABASE_URL und SUPABASE_SERVICE_ROLE_KEY stellt Supabase automatisch bereit.
// "Verify JWT" für diese Funktion AUSSCHALTEN (Schutz über ANFRAGE_WEBHOOK_SECRET).
// =====================================================================
import { createClient } from "jsr:@supabase/supabase-js@2";

const env = (k: string, fallback = "") => Deno.env.get(k) ?? fallback;
const SUPABASE_URL = env("SUPABASE_URL");
const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const WEBHOOK_SECRET = env("ANFRAGE_WEBHOOK_SECRET");
const TENANT = env("GRAPH_TENANT_ID");
const CLIENT_ID = env("GRAPH_CLIENT_ID");
const CLIENT_SECRET = env("GRAPH_CLIENT_SECRET");
const MAIL_FROM = env("MAIL_FROM");
const SITE_URL = env("SITE_URL", "https://www.sicher-tl.de/");

type Anfrage = {
  id: number;
  kunde_id: number | null;
  art: string;
  wunschdatum: string | null;
  flexibel: boolean;
  von_adresse: string;
  von_etage: string | null;
  von_aufzug: boolean;
  nach_adresse: string;
  nach_etage: string | null;
  nach_aufzug: boolean;
  beschreibung: string | null;
  fotos: string[] | null;
  created_at: string;
};

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const datumDE = (iso: string | null) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}` : "offen");
const etage = (e: string | null, aufzug: boolean) =>
  [e, aufzug ? "mit Aufzug" : (e && e !== "Erdgeschoss" ? "ohne Aufzug" : "")].filter(Boolean).join(", ");

function antwort(text: string, status = 200) {
  return new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

async function graphToken(): Promise<string> {
  const res = await fetch(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error(`Token-Fehler: ${data.error_description ?? res.status}`);
  return data.access_token;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return antwort("Method not allowed", 405);
  if (!WEBHOOK_SECRET || req.headers.get("x-webhook-secret") !== WEBHOOK_SECRET) return antwort("Unauthorized", 401);
  if (!TENANT || !CLIENT_ID || !CLIENT_SECRET || !MAIL_FROM) return antwort("Mail-Einstellungen fehlen (Secrets)", 500);

  let a: Anfrage;
  try {
    a = (await req.json()).record;
  } catch {
    return antwort("Ungültige Daten", 400);
  }
  if (!a?.id) return antwort("Keine Anfrage übergeben", 400);

  const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

  const [kundeRes, adminRes] = await Promise.all([
    a.kunde_id
      ? sb.from("kunden").select("name,ansprechpartner,telefon,email,strasse,plz,ort").eq("id", a.kunde_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    sb.from("admin_emails").select("email"),
  ]);
  const k = kundeRes.data as Record<string, string> | null;
  const empfaenger = (adminRes.data ?? []).map((r: { email: string }) => r.email).filter(Boolean);
  if (!empfaenger.length) return antwort("Keine Admin-Adressen hinterlegt");

  // Foto-Links, 7 Tage gültig
  let fotoLinks: string[] = [];
  if (a.fotos?.length) {
    const { data } = await sb.storage.from("fotos").createSignedUrls(a.fotos, 60 * 60 * 24 * 7);
    fotoLinks = (data ?? []).map((d) => d.signedUrl).filter(Boolean) as string[];
  }

  const zeile = (l: string, v: string) =>
    `<tr><td style="padding:6px 12px 6px 0;color:#55705f;vertical-align:top;white-space:nowrap">${l}</td><td style="padding:6px 0;vertical-align:top">${v}</td></tr>`;
  const vonInfo = etage(a.von_etage, a.von_aufzug);
  const nachInfo = etage(a.nach_etage, a.nach_aufzug);
  const tel = k?.telefon ? `<a href="tel:${esc(k.telefon.replace(/\s/g, ""))}">${esc(k.telefon)}</a>` : "–";
  const mail = k?.email ? `<a href="mailto:${esc(k.email)}">${esc(k.email)}</a>` : "–";
  const adresse = k ? [k.strasse, [k.plz, k.ort].filter(Boolean).join(" ")].filter(Boolean).join(", ") : "";

  const html = `<!doctype html><html><body style="margin:0;background:#f4f6f9;font-family:Arial,Helvetica,sans-serif;color:#14231a">
<div style="max-width:620px;margin:0 auto;padding:24px">
<div style="background:#1b5e34;color:#fff;padding:18px 22px;border-radius:10px 10px 0 0">
<div style="font-size:13px;opacity:.85">STL · Sicher Transporter Logistik</div>
<div style="font-size:22px;font-weight:bold;margin-top:4px">Neue Anfrage: ${esc(a.art)}</div></div>
<div style="background:#fff;padding:20px 22px;border-radius:0 0 10px 10px">
<table style="border-collapse:collapse;font-size:15px;width:100%">
${zeile("Kunde", `<b>${esc(k?.name ?? "unbekannt")}</b>${k?.ansprechpartner ? "<br>" + esc(k.ansprechpartner) : ""}`)}
${zeile("Telefon", tel)}
${zeile("E-Mail", mail)}
${adresse ? zeile("Anschrift", esc(adresse)) : ""}
${zeile("Wunschtermin", esc(datumDE(a.wunschdatum)) + (a.flexibel ? " (flexibel)" : ""))}
${zeile("Abholung", esc(a.von_adresse) + (vonInfo ? `<br><span style="color:#55705f">${esc(vonInfo)}</span>` : ""))}
${zeile("Lieferung", esc(a.nach_adresse) + (nachInfo ? `<br><span style="color:#55705f">${esc(nachInfo)}</span>` : ""))}
${zeile("Beschreibung", `<span style="white-space:pre-wrap">${esc(a.beschreibung || "–")}</span>`)}
${fotoLinks.length ? zeile("Fotos", fotoLinks.map((u, i) => `<a href="${esc(u)}">Foto ${i + 1}</a>`).join(" · ") + `<br><span style="color:#55705f;font-size:12px">Links 7 Tage gültig</span>`) : ""}
</table>
<div style="margin-top:22px"><a href="${esc(SITE_URL)}#admin-anfragen" style="background:#1b5e34;color:#fff;text-decoration:none;padding:12px 20px;border-radius:7px;display:inline-block;font-weight:bold">Anfrage im Admin-Bereich öffnen</a></div>
<p style="font-size:12px;color:#55705f;margin-top:22px">Mit „Antworten" schreibst du direkt an den Kunden.</p>
</div></div></body></html>`;

  try {
    const token = await graphToken();
    const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(MAIL_FROM)}/sendMail`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: {
          subject: `Neue Anfrage: ${a.art} – ${k?.name ?? "Kunde"} (${datumDE(a.wunschdatum)})`,
          body: { contentType: "HTML", content: html },
          toRecipients: empfaenger.map((address: string) => ({ emailAddress: { address } })),
          replyTo: k?.email ? [{ emailAddress: { address: k.email, name: k.name ?? "" } }] : [],
        },
        saveToSentItems: true,
      }),
    });
    if (!res.ok) {
      const t = await res.text();
      console.error("Graph sendMail", res.status, t);
      return antwort(`Mail-Fehler ${res.status}: ${t}`, 502);
    }
  } catch (e) {
    console.error(e);
    return antwort(`Mail-Fehler: ${(e as Error).message}`, 502);
  }
  return antwort(`OK – Mail an ${empfaenger.length} Admin(s)`);
});
