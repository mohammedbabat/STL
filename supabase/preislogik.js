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
