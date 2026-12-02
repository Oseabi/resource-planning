/**
 * Pure heuristics for pulling structured fields out of already-extracted
 * document text. No AI, no I/O, safe to unit-test in isolation. Depends only on
 * the static vocabulary data.
 */
import { isKnownTechnicalSkill, SEED_LANGUAGES } from "@/lib/vocabulary";
import type { WorkExperience, Education } from "@/lib/supabase/database.types";

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

// A loose phone matcher; candidates are validated by digit count afterwards.
const PHONE_CANDIDATE_RE = /\+?\d[\d\s().-]{7,16}\d/g;

/** First email address found, lowercased. */
export function extractEmail(text: string): string | null {
  const match = text.match(EMAIL_RE);
  return match ? match[0].toLowerCase() : null;
}

// An SA ID number, solid or in its usual 6-4-3 grouping.
const SA_ID_RE = /(?<!\d)\d{6}[ ]?\d{4}[ ]?\d{3}(?!\d)/g;
// Labels whose value is never a phone: ID numbers, dates of birth, staff and
// student numbers, passports. The value may sit on the same line or the next.
const NOT_A_PHONE_LABEL =
  /^\s*(?:id\s*number\s*\/\s*dob|(?:id|identity)(?:\s*(?:number|no\.?))?|dob|date\s+of\s+birth|persal(?:\s+number)?|student\s*(?:number|no\.?)|passport(?:\s*(?:number|no\.?))?)\b\s*[:.#-]?\s*(.*)$/i;
// A references section lists other people's numbers.
const REFERENCES_HEADING = /^\s*(references?|referees?|reference\s+details)\s*:?\s*$/i;

/**
 * The text with everything that looks like a number but is not the
 * candidate's phone taken out: ID numbers, labelled ID/DOB/staff/student
 * values, and the references section (referees' numbers).
 */
export function withoutNonPhoneNumbers(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let skipNext = false;
  for (const line of lines) {
    if (REFERENCES_HEADING.test(line)) break;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const m = line.match(NOT_A_PHONE_LABEL);
    if (m) {
      if (!m[1]?.trim()) skipNext = true;
      continue;
    }
    out.push(line.replace(SA_ID_RE, " "));
  }
  return out.join("\n");
}

/**
 * First plausible phone number (9–12 digits). Skips email addresses, ID
 * numbers, labelled ID/DOB/staff/student values and the references section,
 * so an ID number or a referee's number is never taken for the candidate's.
 */
export function extractPhone(text: string): string | null {
  const cleaned = withoutNonPhoneNumbers(text).replace(new RegExp(EMAIL_RE.source, "gi"), " ");
  const matches = cleaned.match(PHONE_CANDIDATE_RE);
  if (!matches) return null;

  for (const raw of matches) {
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 9 || digits.length > 12) continue;
    // A real number's shape: a local SA number (0 and nine digits), SA in
    // international form, or anything written with a leading +. Runs of
    // version numbers and years in a skills table have none of these.
    const trimmed = raw.trim();
    const local = digits.length === 10 && digits.startsWith("0");
    const za = digits.startsWith("27") && digits.length === 11;
    if (local || za || trimmed.startsWith("+")) return trimmed.replace(/\s+/g, " ");
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Return every dictionary term that appears in the text, using non-alphanumeric
 * boundaries so "Revit" doesn't match inside "Revitalise". Canonical casing from
 * the dictionary is preserved. Longer matches subsume shorter ones they contain
 * (so "CSCS Gold" wins over a bare "CSCS", "AutoCAD Civil 3D" over "AutoCAD").
 */
export function matchDictionary(text: string, terms: string[]): string[] {
  const found: string[] = [];
  for (const term of terms) {
    // Very short terms ("Go", "R", "C#") collide with ordinary words, so they
    // must match the dictionary's own casing and may not sit inside a compound
    // ("Go-Live" is not the Go language); longer terms stay case-insensitive.
    const isShort = term.replace(/[^A-Za-z]/g, "").length <= 2;
    const trailing = isShort ? "(?![A-Za-z0-9-])" : "(?![A-Za-z0-9])";
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}${trailing}`, isShort ? "" : "i");
    if (re.test(text)) found.push(term);
  }

  // Drop a term that appears as a whole token inside another matched term,
  // "SuccessFactors" beside "SAP SuccessFactors".
  //
  // Token boundaries, not plain containment. "React" contains the letters of
  // "R" and "MongoDB" contains those of "Go", so a substring test quietly
  // deleted both languages from every CV that listed them, and the careful
  // short-term matching above went to waste.
  return found.filter((term) => {
    const lower = term.toLowerCase();
    return !found.some((other) => {
      if (other === term) return false;
      const otherLower = other.toLowerCase();
      return otherLower.length > lower.length && containsToken(otherLower, lower);
    });
  });
}

/** True when `needle` sits in `haystack` bounded by non-alphanumerics. */
function containsToken(haystack: string, needle: string): boolean {
  for (let from = 0; ; from += 1) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return false;
    const before = at === 0 ? "" : haystack[at - 1];
    const after = haystack[at + needle.length] ?? "";
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    from = at;
  }
}

const NAME_LINE_RE = /^[A-Za-z][A-Za-z'’.-]*(?:\s+[A-Za-z][A-Za-z'’.-]*){1,3}$/;

/**
 * Best-effort candidate name. Scans the first several non-empty lines for one that
 * looks like a 2–4 word name (letters only, no digits/@). Falls back to deriving
 * a name from the filename. Rough by design, always confirmed on the form.
 */
export function guessName(text: string, filename?: string): string | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // A labelled name ("Full Name: Thabo Nkosi", or the label on a line of its
  // own with the name under it) beats a guess from the first lines.
  for (let i = 0; i < Math.min(lines.length, 30); i++) {
    const m = NAME_LABEL_RE.exec(lines[i]);
    if (!m) continue;
    let value = cleanNameLine(m[1]?.trim() ? m[1] : (lines[i + 1] ?? ""));
    // "First names: Thabo James" with "Surname: Nkosi" on a line nearby.
    if (value && !/surname/i.test(lines[i])) {
      const surname = surnameNear(lines, i);
      if (surname && !value.toLowerCase().includes(surname.toLowerCase())) value = `${value} ${surname}`;
    }
    if (value && isPlausibleName(value)) return toTitleCase(value);
  }

  for (const line of lines.slice(0, 8)) {
    // A name is never a sentence or a list item: it starts with a capital and
    // anything after a comma is a short suffix ("ALEXANDER CHEN, P.E.").
    if (!/^[A-Z]/.test(line)) continue;
    const afterComma = line.includes(",") ? line.slice(line.indexOf(",") + 1).trim() : "";
    if (afterComma.length > 12) continue;
    const candidate = cleanNameLine(line);
    if (candidate && isPlausibleName(candidate)) return toTitleCase(candidate);
  }

  return filename ? nameFromFilename(filename) : null;
}

/**
 * A heading or label that opens many CVs. Read as a name it gave people called
 * "Curriculum Vitae", "Personal Information" and "Brief Profile".
 */
const NOT_A_NAME_RE =
  /^(?:curriculum\s+vitae|r[eé]sum[eé]|cv|personal\s+(?:details|information|particulars|profile|data)|(?:brief\s+|candidate\s+|professional\s+)?profile|candidate\s+(?:summary|details|overview)|contact(?:\s+details)?|address|(?:career\s+)?objective|(?:professional\s+|executive\s+|career\s+)?summary|introduction|cover\s+(?:page|letter)|references?|skills|education|(?:work\s+)?experience|employment(?:\s+history|\s+record)?|qualifications?|senior\s+certificate|matric\w*|declaration|about\s+me|page\s+\d+|current\s+studies|(?:are|i|using|the|my|to|for|with|and|of|in|this|we|our|your|please|dear|as|an|under|over|when|where)\b)/i;

/** Words a person's name does not contain: job titles, places, schools, tools. */
const NOT_IN_A_NAME_RE =
  /\b(?:analyst|manager|developer|engineer|consultant|specialist|administrator|officer|assistant|director|accountant|graduate|intern|technician|clerk|coordinator|co-ordinator|architect|scientist|tester|secretary|receptionist|controller|certificate|diploma|degree|university|college|school|street|road|avenue|crescent|drive|estate|lane|town|city|province|africa|african|nationality|gauteng|johannesburg|pretoria|durban|centurion|sandton|selenium|java|python|curriculum|vitae|resume|profile|information|details|summary|studies|testing|management|processes|pressure|and|of|the|for|with|to|in|on|at)\b/i;

/** "Full Name(s):", "Name & Surname:", "Names:", "Candidate name:" with or without the value. */
const NAME_LABEL_RE =
  /^(?:full\s+names?(?:\s*\(s\))?|name\s*(?:&|and)\s*surname|names?|candidate(?:['’]s)?\s+name|first\s+names?(?:\s*(?:&|and)\s*surname)?)\s*[:\-–]?\s*(.*)$/i;

/** Strip what surrounds a name on its line: "CV of", "Mr", "'s Resume", a comma and suffixes. */
function cleanNameLine(line: string): string {
  return line
    .split(",")[0]
    .replace(/^(?:(?:curriculum\s+vitae|cv|r[eé]sum[eé])\s+of\s+|(?:mr|mrs|ms|miss|dr|prof)\.?\s+)/i, "")
    .replace(/(?:[’']s)?(?:\s+(?:cv|r[eé]sum[eé]|curriculum\s+vitae))$/i, "")
    .replace(/[’']s$/i, "")
    .replace(/\s+n[ée]e\s+.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The value of a "Surname:" line within a few lines of a first-names label. */
function surnameNear(lines: string[], i: number): string | null {
  const start = Math.max(0, i - 4);
  const near = lines.slice(start, i + 6);
  for (let k = 0; k < near.length; k++) {
    const m = /^surname\s*[:\-–]?\s*(.*)$/i.exec(near[k]);
    if (!m) continue;
    // The value on the label's line, or on the next line when the label stands alone.
    const value = (m[1].trim() || near[k + 1] || "").trim();
    if (/^[A-Za-z][A-Za-z'’ -]{1,30}$/.test(value) && !/^(?:first\s+)?names?\b/i.test(value)) return value;
  }
  return null;
}

/** Two to four words of letters, at least two of them real words, and not a heading. */
function isPlausibleName(value: string): boolean {
  if (value.length < 3 || value.length > 50 || !NAME_LINE_RE.test(value)) return false;
  if (NOT_A_NAME_RE.test(value) || NOT_IN_A_NAME_RE.test(value)) return false;
  return value.split(" ").filter((w) => w.replace(/[^A-Za-z]/g, "").length >= 2).length >= 2;
}

function nameFromFilename(filename: string): string | null {
  const base = filename
    .replace(/\.[^.]+$/, "")
    // "LouisahRefilwe_Leketi" is two names written together.
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\b(cv|resume|curriculum vitae|final|updated|copy)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base || /\d/.test(base)) return null;
  const words = base.split(" ").filter(Boolean);
  if (words.length < 2 || words.length > 4 || !isPlausibleName(base)) return null;
  return toTitleCase(base);
}

function toTitleCase(value: string): string {
  return value
    .toLowerCase()
    .split(" ")
    .map((w) => (w.length ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

/**
 * Guess the current role by matching the text against a known role list and
 * returning the longest (most specific) match, e.g. "Senior Structural Engineer"
 * over "Structural Engineer".
 */
export function guessRole(text: string, roles: string[]): string | null {
  const matches = matchDictionaryAll(text, roles);
  if (matches.length === 0) return null;
  return matches.reduce((longest, r) => (r.length > longest.length ? r : longest));
}

/** Like matchDictionary but without subsumption (used internally for role ranking). */
function matchDictionaryAll(text: string, terms: string[]): string[] {
  return terms.filter((term) => {
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}(?![A-Za-z0-9])`, "i");
    return re.test(text);
  });
}

const YEARS_RE = /(\d{1,2})\s*\+?\s*years?/gi;

// "19 years of overall experience", "15+ years' experience", "10 years experience"
const EXPLICIT_YEARS_RE =
  /(\d{1,2})\s*\+?\s*years?['’]?\s*(?:of\s+)?(?:overall\s+|total\s+|combined\s+|professional\s+|relevant\s+|industry\s+|hands[- ]on\s+)*experience/gi;

/**
 * Years of experience the CV states outright. Preferred over both the largest
 * "N years" mention and any date-span estimate, because it is the candidate's
 * own headline figure.
 */
export function explicitExperienceYears(text: string): number | null {
  let max: number | null = null;
  for (const match of text.matchAll(EXPLICIT_YEARS_RE)) {
    const n = Number(match[1]);
    if (!Number.isNaN(n) && n > 0 && n < 60 && (max === null || n > max)) max = n;
  }
  return max;
}

/** Largest "N years" figure mentioned; a rough proxy for total experience. */
export function guessExperienceYears(text: string): number | null {
  let max: number | null = null;
  for (const match of text.matchAll(YEARS_RE)) {
    const n = Number(match[1]);
    if (!Number.isNaN(n) && (max === null || n > max)) max = n;
  }
  return max;
}

/**
 * Split a block (e.g. a Skills section) into individual items. Handles bullets,
 * commas, pipes, semicolons, slashes-between-spaces, and newlines. Drops empties,
 * dedupes case-insensitively, and skips prose-like lines that are clearly not tags.
 */
const BULLET_START_RE = /^[\s]*[-–—*•·▪◦‣∙]\s*/;

/**
 * Re-join lines that a PDF/Word layout wrapped mid-item, so "Mentorship & Talent\n
 * Development" becomes one item instead of two fragments. A line starts a new item
 * only when it is bulleted or the previous line ended a sentence.
 */
/** Roughly the width at which a layout wraps a line rather than ending an item. */
const WRAPPED_LINE_LENGTH = 60;

/**
 * Whether `line` continues `prev` rather than starting a new item. Only joins
 * when `prev` looks genuinely unfinished, so a plain newline-separated list
 * ("MongoDB\nPostgreSQL") stays as separate items.
 */
/**
 * The start of a labelled group in a skills list, "Frontend:  React, Vite".
 * Requires whitespace after the colon so a time ("09:00") or a ratio does not
 * qualify.
 */
const GROUP_LABEL_START_RE = /^[A-Z][A-Za-z0-9 &/+.#-]{1,30}:\s/;

function isContinuation(prev: string, line: string): boolean {
  // A grouped skills list wraps to roughly the width of a wrapped sentence, so
  // the length test below joined each group onto the one above it. That glued
  // the last skill of one group to the next group's label and invented
  // "R Frontend: React" and "PDFKit Databases: PostgreSQL".
  if (GROUP_LABEL_START_RE.test(line)) return false;
  if (/[.!?;:]$/.test(prev)) return false; // prev completed a sentence/label
  if (/[-‐‑‒]$/.test(prev)) return true; // word split across the break
  if (/[,&/+]$/.test(prev)) return true; // dangling separator
  if (/\b(?:and|or|with|including|the|of|to|for|a|an|in|on)$/i.test(prev)) return true;
  if (/^[a-z]/.test(line)) return true; // lowercase fragment
  return prev.length > WRAPPED_LINE_LENGTH; // long enough to have been wrapped
}

export function unwrapLines(text: string): string[] {
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const prev = out[out.length - 1];

    if (BULLET_START_RE.test(rawLine) || prev === undefined || !isContinuation(prev, line)) {
      out.push(line);
    } else if (/[-‐‑‒]$/.test(prev)) {
      out[out.length - 1] = `${prev}${line}`;
    } else {
      out[out.length - 1] = `${prev} ${line}`;
    }
  }
  return out;
}

const LEADING_FILLER_RE = /^(?:and|or|including|incl\.?|such as|e\.?g\.?|etc\.?|with|plus)\s+/i;
const FILLER_ITEMS = new Set([
  "and", "or", "etc", "including", "the", "a", "an", "with", "across", "for", "to",
  "of", "in", "on", "as", "by", "from", "other", "others", "various",
]);
/** Category labels that describe a group rather than being a skill themselves. */
const META_LABEL_RE =
  /\b(skills?|competenc\w*|tools?|environments?|expertise|proficienc\w*|areas?|technolog\w*|languages?|frameworks?|platforms?|libraries|methodolog\w*|front[- ]?end|back[- ]?end|full[- ]?stack|databases?|devops|testing|security|enterprise|other)\b/i;

/**
 * A link to the work is not a skill: "github.com/Oseabi/chat-app".
 *
 * Careful with the bare-domain case. A first attempt treated any ".io", ".dev"
 * or ".app" name as a link and lost "Socket.io (WebSockets)", so a bare domain
 * only counts on the TLDs no product is named after, plus the deploy hosts CVs
 * actually link to.
 */
const URL_ITEM_RE =
  /https?:\/\/|(?:^|\s)www\.|\b[a-z0-9-]+\.[a-z]{2,}\/\S|\b[a-z0-9-]+\.(?:vercel\.app|netlify\.app|github\.io|pages\.dev|herokuapp\.com)\b|\b[a-z0-9-]+\.(?:com|co\.za|org|net)\b/i;

/**
 * A clause lifted out of a sentence rather than the name of a skill. Comma
 * splitting a paragraph produces plenty of these, and they read as nonsense on
 * a profile: "supporting multiple chat rooms" was listed as a technical skill.
 *
 * Only applied from three words up, so one-word gerunds that genuinely are
 * skills ("Reporting", "Budgeting") and short terms ("Managed Services") stay.
 */
const PROSE_START_RE =
  /^(?:[a-z]+ing|designed|developed|implemented|delivered|built|created|configured|maintained|performed|supported|applied|deployed|persisted|achieved|assisted|coordinated|conducted|executed|improved|increased|reduced|responsible)\b/i;

function cleanItem(raw: string): string | null {
  let v = raw.replace(BULLET_START_RE, "").replace(/[\s.,;:]+$/, "").trim();
  v = v.replace(LEADING_FILLER_RE, "").trim();
  // Repair brackets orphaned by comma-splitting, e.g. "SAP (S/4HANA" / "SuccessFactors)".
  if (v.includes("(") && !v.includes(")")) v = v.replace(/\s*\(\s*/, " ").trim();
  if (v.includes(")") && !v.includes("(")) v = v.replace(/\s*\)\s*/, "").trim();
  v = v.replace(/\s+/g, " ").trim();

  if (v.length < 2 || v.length > 45) return null;
  if (v.split(/\s+/).length > 6) return null;
  if (URL_ITEM_RE.test(v)) return null;
  if (v.split(/\s+/).length >= 3 && PROSE_START_RE.test(v)) return null;
  if (FILLER_ITEMS.has(v.toLowerCase())) return null;
  if (!/[A-Za-z]/.test(v)) return null;
  return v;
}

/**
 * Split a block (e.g. a Skills section) into individual items. Handles bullets,
 * commas, pipes, semicolons, slashes-between-spaces, wrapped lines, and
 * "Category: a, b, c" groupings. Drops filler and prose-like fragments.
 */
/**
 * Split a list line on its separators, ignoring any that sit inside brackets,
 * and treat a closing bracket followed by a capital as a separator too.
 *
 * "SQL (PostgreSQL, MS SQL)" is one skill written with its dialects. Splitting
 * on the inner comma produced "SQL (PostgreSQL" and "MS SQL)", which the
 * bracket repair below then turned into a "SQL PostgreSQL" nobody has heard of.
 * The closing-bracket rule covers the other half of the same line, "Microsoft
 * Excel (Advanced) Jira", where the CV simply left out a comma.
 */
function splitListLine(body: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;

  const flush = () => {
    parts.push(current);
    current = "";
  };

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];

    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);

    if (depth === 0) {
      if (ch === "," || ch === ";" || ch === "|" || ch === "\t") {
        flush();
        continue;
      }
      // A slash separates items only when it stands alone, so "Agile/Scrum"
      // survives while "AS-IS / TO-BE" splits.
      if (ch === "/" && /\s$/.test(current) && /^\s/.test(body.slice(i + 1))) {
        flush();
        continue;
      }
      // "(Advanced) Jira": a new item starts after the bracket closes.
      if (ch === " " && current.endsWith(")") && /^[A-Z]/.test(body.slice(i + 1))) {
        flush();
        continue;
      }
    }

    current += ch;
  }

  flush();
  return parts;
}

/** "SAP (S/4HANA, ECC, GRC)": a prefix followed by a bracketed list of two or more. */
const BRACKETED_GROUP_RE = /^(.{2,40}?)\s*\(([^)]*,[^)]*)\)$/;

/**
 * Expand "SAP (S/4HANA, ECC, GRC, SuccessFactors)" into the vendor, each
 * product, and each product under the vendor's name, so "SAP GRC" is matchable
 * and a bare "GRC" is not the only record of it.
 *
 * The combination is skipped where the inner item already carries the prefix,
 * which is what separates a vendor listing its products from a language listing
 * its dialects: "SQL (PostgreSQL, MS SQL)" must not yield a "SQL PostgreSQL".
 *
 * Only groups containing a comma are expanded. A single bracket is a version or
 * a qualifier rather than a list, and "JavaScript (ES6+)" reads better whole.
 */
function expandBracketedGroup(chunk: string): string[] {
  const match = chunk.trim().match(BRACKETED_GROUP_RE);
  if (!match) return [chunk];

  const prefix = match[1].trim();
  const inner = match[2]
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (inner.length < 2) return [chunk];

  const prefixToken = prefix.toLowerCase().replace(/[^a-z0-9]/g, "");
  const out = [prefix, ...inner];
  for (const item of inner) {
    const flat = item.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (prefixToken.length >= 2 && !flat.includes(prefixToken)) out.push(`${prefix} ${item}`);
  }
  return out;
}

export function parseListItems(text: string): string[] {
  if (!text) return [];
  const chunks: string[] = [];

  for (const entry of unwrapLines(text)) {
    const body = entry.replace(BULLET_START_RE, "").trim();
    if (!body) continue;

    // "Programme & Project Leadership: Enterprise Programme Management, ..."
    const grouped = body.match(/^([^:]{3,45}):\s*(.+)$/);
    if (grouped) {
      const label = grouped[1].trim();
      if (!META_LABEL_RE.test(label)) chunks.push(label);
      chunks.push(...splitListLine(grouped[2]).flatMap(expandBracketedGroup));
    } else {
      chunks.push(...splitListLine(body).flatMap(expandBracketedGroup));
    }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const chunk of chunks) {
    const cleaned = cleanItem(chunk);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

const TRAILING_YEAR_RE = /\s*[–—-]?\s*(?:19|20)\d{2}\s*$/;

/**
 * Certifications are one-per-line and often carry an awarding body and year
 * ("PRINCE2 – APMG International 2016"), so they need looser limits than tag-like
 * list items, splitting them on commas would shred the name.
 */
export function parseCertificationItems(text: string): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];

  for (const entry of unwrapLines(text)) {
    let v = entry.replace(BULLET_START_RE, "").replace(TRAILING_YEAR_RE, "").trim();
    v = v.replace(/[\s.,;:]+$/, "").trim();
    if (v.length < 2 || v.length > 90) continue;
    if (v.split(/\s+/).length > 12) continue;
    if (!/[A-Za-z]/.test(v)) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out.slice(0, 20);
}

// Heuristic markers that a bare (non-dictionary) skill is technical.
const TECH_HINT_RE =
  /(\.js\b|\.net\b|\+\+|#$|\bsql\b|\bapi(s)?\b|\baws\b|\bazure\b|\bgcp\b|\bdocker\b|\bkubernetes\b|\bpython\b|\bjava\b|\bnode\b|\breact\b|\bhtml\b|\bcss\b|\bframework\b|\bdatabase\b|\bcloud\b|\bdevops\b|\bgit\b|\blinux\b|\bexcel\b|\bpower\s?bi\b|\btableau\b)/i;

/** Classify parsed skill items into technical vs professional buckets. */
export function classifySkills(items: string[]): { technical: string[]; professional: string[] } {
  const technical: string[] = [];
  const professional: string[] = [];
  for (const item of items) {
    if (isKnownTechnicalSkill(item) || TECH_HINT_RE.test(item)) technical.push(item);
    else professional.push(item);
  }
  return { technical, professional };
}

// Month names only, a generic [A-Za-z]{3,9} prefix would swallow real words,
// e.g. "Financial Officer 2007 – 2009" would lose "Officer" from the title.
const MONTH = String.raw`(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?`;
const DATE_TOKEN = String.raw`(?:${MONTH}[\s/-]*)?\d{4}|\d{1,2}\/\d{4}`;

// Matches "2019 - Present", "Jan 2020 – Dec 2022", "2018 to 2020", "03/2019 - 05/2021".
const DATE_RANGE_RE = new RegExp(
  String.raw`(${DATE_TOKEN})\s*(?:-|–|—|to|until)\s*(${DATE_TOKEN}|present|current|now|to date|ongoing)`,
  "i",
);

function splitTitleCompany(line: string): { title: string; company: string | null } {
  const separators = [" at ", " @ ", " | ", " - ", " – ", ", "];
  for (const sep of separators) {
    const idx = line.toLowerCase().indexOf(sep.toLowerCase());
    if (idx > 0) {
      return { title: line.slice(0, idx).trim(), company: line.slice(idx + sep.length).trim() || null };
    }
  }
  return { title: line.trim(), company: null };
}

/**
 * Best-effort work-history parse. Handles the common layout where a title/company
 * line is followed by a date-range line (with any number of blank lines between, 
 * .docx exports insert blanks between every paragraph). A non-date line that is
 * immediately followed by a date line is treated as that entry's header; other
 * non-date lines become the current entry's description.
 */
export function parseExperience(text: string): WorkExperience[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const entries: WorkExperience[] = [];

  let current: WorkExperience | null = null;
  let desc: string[] = [];
  let pendingHeader: string | null = null;
  // Set right after an entry header; the following line is often the employer.
  let awaitingCompany = false;

  const flush = () => {
    if (current) {
      if (desc.length) current.description = desc.join("\n").trim();
      entries.push(current);
    }
    current = null;
    desc = [];
    awaitingCompany = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const dateMatch = line.match(DATE_RANGE_RE);
    if (dateMatch) {
      flush();
      const isCurrent = /present|current|now|to date|ongoing/i.test(dateMatch[2]);
      let header = line.replace(DATE_RANGE_RE, "").replace(/[|\-–—,]\s*$/, "").trim();
      if (header.length < 3) header = pendingHeader ?? "";
      pendingHeader = null;
      const { title, company } = splitTitleCompany(header);
      current = {
        title: title || "Role",
        company: company ?? "",
        start_date: dateMatch[1].trim(),
        end_date: isCurrent ? null : dateMatch[2].trim(),
        is_current: isCurrent,
        description: null,
      };
      awaitingCompany = !company;
      continue;
    }

    const nextIsDate = i + 1 < lines.length && DATE_RANGE_RE.test(lines[i + 1]);
    if (nextIsDate) {
      pendingHeader = line; // header for the upcoming date entry
      awaitingCompany = false;
      continue;
    }

    if (!current) continue;

    // The first plain, short line under a header is the employer, not prose.
    if (awaitingCompany && isCompanyLine(line)) {
      current.company = line.replace(/[.,;:]\s*$/, "").trim();
      awaitingCompany = false;
      continue;
    }

    awaitingCompany = false;
    desc.push(line.replace(/^[\-–—*•·▪◦‣∙]\s*/, ""));
  }
  flush();

  // Nothing matched, so fall back to reading each line as a job in its own
  // right. Plenty of CVs, especially early-career ones, list employment with no
  // dates at all: "Timula gemer & water- bookkeeper". Requiring a date range
  // dropped every one of those, leaving the work history empty, which is worse
  // than an entry whose dates are unknown.
  //
  // Guarded on finding nothing, so a CV that already parses cannot be affected.
  if (entries.length === 0) return datelessEntries(lines);

  return entries.slice(0, 15);
}

/** Roles seen on the CVs this has to read, used to tell a job from a heading. */
const ROLE_WORD_RE =
  /\b(?:manager|consultant|analyst|developer|engineer|administrator|assistant|officer|director|specialist|coordinator|supervisor|technician|architect|designer|accountant|bookkeeper|clerk|agent|advisor|adviser|lead|head|intern|trainee|representative|beautician|cashier|waiter|waitress|tutor|teacher|nurse|driver)\b/i;

/**
 * Split "Employer- Role" into its halves.
 *
 * Looser than splitTitleCompany, which needs spaces either side of the dash.
 * These lines are typed by hand and the spacing is inconsistent: "RC Belle-
 * beautician", "Timula gemer & water- bookkeeper", "Cyprus direct marketing
 * (Credico)-Independent sales agent" all appear on one CV. The last dash is
 * used so a hyphenated employer name stays intact.
 */
function splitOnDash(line: string): [string, string | null] {
  const at = Math.max(line.lastIndexOf("-"), line.lastIndexOf("–"), line.lastIndexOf("—"));
  if (at <= 0) return [line, null];

  const left = line.slice(0, at).trim();
  const right = line.slice(at + 1).trim();
  // Too short either side and this was a hyphenated word, not a separator.
  return left.length >= 3 && right.length >= 3 ? [left, right] : [line, null];
}

/**
 * One job per line, for CVs that carry no dates.
 *
 * Only the lines that name a recognisable role are taken, so a stray heading or
 * a line of prose in the same section does not become an employment record.
 */
function datelessEntries(lines: string[]): WorkExperience[] {
  const out: WorkExperience[] = [];

  for (const line of lines) {
    if (line.length < 6 || line.length > 90) continue;
    if (/^[\-–—*•·▪◦‣∙]/.test(line)) continue; // a bullet is a duty, not a job
    if (/[.!?]$/.test(line)) continue; // a sentence is prose
    if (!ROLE_WORD_RE.test(line)) continue;

    const [left, right] = splitOnDash(line);
    // Written employer-first on this layout, but the half naming the role is
    // the title whichever side it landed on.
    const roleIsRight = right !== null && ROLE_WORD_RE.test(right);

    out.push({
      title: (roleIsRight ? right : left).trim() || "Role",
      company: (roleIsRight ? left : (right ?? "")).trim(),
      start_date: null,
      end_date: null,
      is_current: false,
      description: null,
    });
  }

  return out.slice(0, 15);
}

/** A short, non-bullet, non-sentence line directly under a role header. */
function isCompanyLine(line: string): boolean {
  if (/^[\-–—*•·▪◦‣∙]/.test(line)) return false;
  if (line.length > 70) return false;
  if (/[.!?]$/.test(line)) return false;
  if (/:$/.test(line)) return false; // e.g. "Major Clients:"
  if (line.split(/\s+/).length > 9) return false;
  return true;
}

const QUALIFICATION_HINT_RE =
  /\b(b\.?sc|b\.?eng|b\.?com|b\.?a\b|bba|m\.?sc|m\.?eng|mba|ph\.?d|bachelor|master|magister|doctorate|doctoral|honours|postgraduate|undergraduate|diploma|degree|certificate|matric(?:ulation)?|national senior certificate|hnd|hnc|nvq)\b/i;
const YEAR_RE = /\b(19|20)\d{2}\b/;

const INSTITUTION_RE =
  /\b(university|universiteit|college|institute|academy|polytechnic|school of|(?:high|secondary|primary|hoer|hoerskool) school|hoerskool)\b/i;
/** Lines that are clearly a certification/short course rather than a qualification. */
const CERTIFICATE_LINE_RE = /^(?:certified\b|certification\b|certificate in\b)|\b(?:foundation|practitioner|training|course|programme|program)\b/i;
const IN_PROGRESS_RE = /\((?:in progress|ongoing|current|present|incomplete|expected[^)]*|due[^)]*)\)/i;
/**
 * A degree classification written after the award, "(First Class Honours)".
 * The parens are stripped further down, which glued the class onto the name and
 * left "BEng Civil Engineering First Class Honours" as the qualification. That
 * no longer matches the award a tender asks for, so the class is dropped.
 */
const GRADE_PAREN_RE =
  /\(\s*(?:first|second|third|upper|lower|distinction|merit|pass|cum laude|magna cum laude|summa cum laude)[^)]*\)/i;

/**
 * Best-effort education parse: one entry per qualification-looking line. Requires
 * a degree/qualification word or a named institution, a bare year is too weak a
 * signal, since combined "Education & Certifications" blocks list dated courses.
 */
export function parseEducation(text: string): Education[] {
  if (!text) return [];
  const lines = unwrapLines(text).map((l) => l.replace(BULLET_START_RE, "").trim()).filter(Boolean);
  const out: Education[] = [];
  // An institution written on its own line, waiting for the qualification it
  // belongs to. CVs put it either side, so it is attached backwards when the
  // previous entry still needs one and forwards otherwise.
  let pendingInstitution: string | null = null;

  for (const original of lines) {
    if (original.length > 140) continue;
    // Combined "Education & Certifications" blocks feed both parsers; keep
    // certificate-style lines out of the education timeline.
    if (CERTIFICATE_LINE_RE.test(original)) continue;
    if (!QUALIFICATION_HINT_RE.test(original) && !INSTITUTION_RE.test(original)) continue;

    // A line naming only a school is that school, not something studied there.
    // Listing it as a qualification put "University of Johannesburg" in a
    // candidate's list of degrees.
    if (INSTITUTION_RE.test(original) && !QUALIFICATION_HINT_RE.test(original)) {
      const name = original.replace(YEAR_RE, "").replace(/[\s.,-]+$/, "").trim();
      const previous = out[out.length - 1];
      if (previous && !previous.institution) previous.institution = name;
      else pendingInstitution = name;
      continue;
    }

    const inProgress = IN_PROGRESS_RE.test(original);
    const line = original.replace(IN_PROGRESS_RE, "").trim();
    const yearMatch = line.match(YEAR_RE);
    const year = yearMatch ? yearMatch[0] : null;
    let rest = line
      .replace(YEAR_RE, "")
      .replace(GRADE_PAREN_RE, "")
      .replace(/[()]/g, "")
      .trim();
    let institution: string | null = null;
    // The pipe matters: CVs written in two columns export as
    // "BCom Information Systems | University of North-West", and without it the
    // school stayed glued to the degree, so the same qualification appeared
    // twice, once bare and once with the institution attached.
    const sepMatch = rest.split(/\s+(?:at|from|-|–|\||,)\s+/i);
    let qualification = rest;
    if (sepMatch.length > 1) {
      qualification = sepMatch[0].trim();
      institution = sepMatch.slice(1).join(" ").trim() || null;
    }
    rest = qualification.replace(/[\s.,-]+$/, "").trim();
    if (!rest) continue;

    out.push({
      qualification: inProgress ? `${rest} (in progress)` : rest,
      field: null,
      institution: institution ?? pendingInstitution,
      year: inProgress ? null : year,
    });
    pendingInstitution = null;
  }
  return out.slice(0, 10);
}

const URL_RE = /https?:\/\/[^\s)]+|(?:www\.)?linkedin\.com\/[^\s)]+|(?:www\.)?github\.com\/[^\s)]+/gi;

/** Pull LinkedIn and a portfolio/GitHub URL from the text. */
export function extractLinks(text: string): { linkedin_url: string | null; portfolio_url: string | null } {
  const matches = text.match(URL_RE) ?? [];
  let linkedin: string | null = null;
  let portfolio: string | null = null;
  for (const raw of matches) {
    const url = raw.startsWith("http") ? raw : `https://${raw}`;
    if (/linkedin\.com/i.test(url)) {
      linkedin = linkedin ?? url;
    } else if (!portfolio) {
      portfolio = url;
    }
  }
  return { linkedin_url: linkedin, portfolio_url: portfolio };
}

/** Languages found by matching against the known languages list. */
export function extractLanguages(text: string): string[] {
  return matchDictionary(text, [...SEED_LANGUAGES]);
}
