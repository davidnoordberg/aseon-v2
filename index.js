import express from 'express';
import cors from 'cors';
import fetch from 'node-fetch';
import { Pool } from 'pg';

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(cors({ origin: process.env.BASE_ORIGIN || '*'}));

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const requireAuth = (req, res, next) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!process.env.AUTH_TOKEN || token !== process.env.AUTH_TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
};

// --- helpers ---
const clamp = (s, n) => (s || '').trim().split(/\s+/).slice(0, n*2).join(' ').slice(0, n*6); // rough
const within = (n, min, max) => Math.max(min, Math.min(n, max));

async function callLLM({ system, prompt, max_tokens = 300 }) {
  const url = `${process.env.LLM_API_BASE}/chat/completions`;
  const body = {
    model: process.env.LLM_MODEL || 'gpt-5-mini',
    temperature: Number(process.env.LLM_TEMPERATURE || 0.2),
    max_tokens,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt }
    ]
  };
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.LLM_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error(`LLM error ${r.status}`);
  const j = await r.json();
  return j.choices?.[0]?.message?.content?.trim() || '';
}

function extractQAs(html = '') {
  // heuristics: <details><summary>Q</summary><p>A</p>, or h2/h3 + following p
  const qas = [];
  const details = [...html.matchAll(/<details[^>]*>\s*<summary[^>]*>(.*?)<\/summary>([\s\S]*?)<\/details>/gi)];
  for (const m of details) {
    const q = (m[1] || '').replace(/<[^>]+>/g, '').trim();
    const a = (m[2] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (q && a) qas.push({ q, a });
  }
  if (qas.length < 3) {
    const blocks = [...html.matchAll(/<(h2|h3)[^>]*>(.*?)<\/\1>\s*<p[^>]*>([\s\S]*?)<\/p>/gi)];
    for (const m of blocks) {
      const q = (m[2] || '').replace(/<[^>]+>/g, '').trim();
      const a = (m[3] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (q && a) qas.push({ q, a });
    }
  }
  return qas;
}

function getTitle(html='') {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].trim() : '';
}
function getMetaDesc(html='') {
  const m = html.match(/<meta[^>]+name=["']description["'][^>]*>/i);
  if (!m) return '';
  const c = m[0].match(/content=["']([\s\S]*?)["']/i);
  return c ? c[1].trim() : '';
}

// --- SEO ---
app.post('/analyze/seo', requireAuth, async (req, res) => {
  try {
    const { html = '', locale = 'nl-NL', rules = {} } = req.body || {};
    const title = getTitle(html);
    const meta = getMetaDesc(html);

    const t = (title || '').trim();
    const m = (meta || '').trim();

    const titleOk = t.length >= 10 && t.length <= 65;
    const metaOk  = m.length >= 120 && m.length <= 160;

    let title_variants = [];
    let meta_variants  = [];

    if (!titleOk || !metaOk) {
      const sys = `You are a pragmatic Dutch SEO editor. Keep brand voice, avoid sales fluff.`;
      const prompt = `Herschrijf de volgende titel en meta tot binnen de ranges (Titel ≤65 tekens; Meta 120–160).\n\nTitel: ${t || '(leeg)'}\nMeta: ${m || '(leeg)'}\n\nGeef twee varianten als JSON: {"title_variants":["...","..."],"meta_variants":["...","..."]}`;
      const out = await callLLM({ system: sys, prompt, max_tokens: 300 });
      try {
        const parsed = JSON.parse(out);
        title_variants = (parsed.title_variants || []).map(s => s.trim()).slice(0,2);
        meta_variants  = (parsed.meta_variants  || []).map(s => s.trim()).slice(0,2);
      } catch {
        // fallback naive trims
        title_variants = [t.slice(0, 65), t.slice(0, 65)];
        meta_variants  = [m.slice(0, 160), m.slice(0, 160)];
      }
    } else {
      title_variants = [t, t];
      meta_variants  = [m, m];
    }

    // Canonical/OG patches (rules-first)
    const canonical_patch = '<link rel="canonical" href="{{URL}}">';
    const og_patches = [
      '<meta property="og:title" content="{{TITLE}}">',
      '<meta property="og:description" content="{{META}}">'
    ];

    const copy_review = {
      readability: 'unknown',
      issues: [],
      notes: []
    };

    const uniqueness_key = (t || '').toLowerCase().replace(/\s+/g,' ').slice(0,120);

    return res.json({
      title_variants,
      meta_variants,
      canonical_patch,
      og_patches,
      copy_review,
      uniqueness_check: { key: uniqueness_key }
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// --- AEO ---
app.post('/analyze/aeo', requireAuth, async (req, res) => {
  try {
    const { html = '', locale = 'nl-NL', rules = {} } = req.body || {};
    const raw = extractQAs(html);

    const faqs = [];
    for (const { q, a } of raw) {
      const needsLLM = a.split(/\s+/).length > 80 || /(?:(?:€|\$)|koop|nu|promo|korting)/i.test(a) || !/[?]$/.test(q);
      if (needsLLM) {
        const sys = 'Je bent een feitelijke Nederlandse helpcenter-redacteur. Antwoorden ≤80 woorden, geen promo.';
        const prompt = `Trim en verbeter Q&A, feitelijk, maximaal 80 woorden. Retourneer JSON: {"q":"...","a":"...","why_changed":["..."],"parity_proof":["quote of overlap"]}.\n\nQ: ${q}\nA: ${a}`;
        const out = await callLLM({ system: sys, prompt, max_tokens: 280 });
        try {
          const j = JSON.parse(out);
          faqs.push({
            question_final: (j.q || '').trim().replace(/\?$/,'') + '?',
            answer_final: (j.a || '').trim().slice(0, 600),
            why_changed: j.why_changed || ['trim/taalconsistentie'],
            parity_proof: j.parity_proof || []
          });
        } catch {
          faqs.push({
            question_final: q.trim().replace(/\?$/,'') + '?',
            answer_final: a.split(/\s+/).slice(0,80).join(' '),
            why_changed: ['fallback-trim'],
            parity_proof: []
          });
        }
      } else {
        faqs.push({
          question_final: q.trim().replace(/\?$/,'') + '?',
          answer_final: a.split(/\s+/).slice(0,80).join(' '),
          why_changed: [],
          parity_proof: [a.slice(0, 120)]
        });
      }
    }

    const mainEntity = faqs.map(x => ({
      "@type": "Question",
      name: x.question_final,
      acceptedAnswer: { "@type": "Answer", text: x.answer_final }
    }));

    const faqpage_jsonld = {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity
    };

    const existing_questions = raw.map(({ q }) => q);

    return res.json({ existing_questions, faqs, faqpage_jsonld });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// --- GEO ---
app.post('/analyze/geo', requireAuth, async (req, res) => {
  try {
    const { html = '', rules = {}, verified_profiles = [] } = req.body || {};

    const nameMatch = html.match(/<meta[^>]+property=["']og:site_name["'][^>]*content=["']([^"']+)/i);
    const urlMatch  = html.match(/<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)/i);
    const logoMatch = html.match(/<img[^>]+logo[^>]*src=["']([^"']+)/i);

    const org = {
      "@context": "https://schema.org",
      "@type": "Organization",
      name: nameMatch ? nameMatch[1] : 'NEEDS DATA',
      url: urlMatch ? urlMatch[1] : 'NEEDS DATA',
      logo: logoMatch ? logoMatch[1] : undefined,
      sameAs: verified_profiles.filter(Boolean)
    };

    const website = {
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: org.name,
      url: org.url,
      potentialAction: {
        "@type": "SearchAction",
        target: `${org.url || ''}/?s={search_term_string}`,
        "query-input": "required name=search_term_string"
      }
    };

    const parity_notes = [
      nameMatch ? 'name in DOM gevonden' : 'name ontbreekt → review',
      urlMatch ? 'url in DOM gevonden' : 'url ontbreekt → review',
      logoMatch ? 'logo in DOM gevonden' : 'logo ontbreekt (optioneel)'
    ];

    return res.json({
      organization_jsonld: org,
      website_jsonld: website,
      parity_notes
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// Health
app.get('/health', (req, res) => res.json({ ok: true }));

app.listen(process.env.PORT || 3000, () => {
  console.log('Experts API listening on', process.env.PORT || 3000);
});
