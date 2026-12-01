/**
 * The 2019-2020 client submission form: "BMW 20200319_<Name>", "TYME ...",
 * "NEF ...". About 160 of these sit in the candidate archive.
 *
 * It is not the TiPP template. A labelled header (FIRST NAME & SECOND NAME,
 * POSITION, ID NUMBER/DOB, DESIGNATED GROUP, LANGUAGES, NOTICE PERIOD), a
 * BRIEF CURRICULUM VITAE with an EXECUTIVE SUMMARY, a qualification table,
 * certificates, a skills list, OTHER ACHIEVEMENTS and an EMPLOYMENT RECORD
 * of "Company: / Position: / Employment Date: / Duties:" blocks.
 *
 * Two shapes of the same form arrive. The Word copy puts every label and
 * value on its own line ("Company:", "Position:", "Employment Date:", then
 * the three values). The PDF copy keeps them on one line ("Company: Example
 * Holdings Ltd") and repeats the document title at the top of every page.
 * Both are read here. The generic reader took a label for the person's name
 * ("Position Financial Accountant"), which held every one of them back.
 *
 * The ID NUMBER/DOB cell carries an ID number as often as a date of birth.
 * An ID number is never kept.
 */
import type { ExtractedCandidateFields } from "@/lib/extraction/types";
import { emptyExtractedFields } from "@/lib/extraction/types";
import { classifySkills } from "@/lib/extraction/heuristics";
import {
  expandSkillLine,
  isSkillHeading,
  mapAvailability,
  parseQualificationTable,
  splitDuration,
  splitList,
  yearsFromRows,
} from "@/lib/extraction/tipp-template";
import type { WorkExperience } from "@/lib/supabase/database.types";

const NAME_LABEL_RE = /^FIRST NAME\s*&\s*(?:SECOND NAME|SURNAME)\b/i;
const HEADER_LABELS = [
  ["name", NAME_LABEL_RE],
  ["position", /^POSITION\b/i],
  ["dob", /^ID NUMBER\s*\/\s*DOB\b/i],
  ["group", /^DESIGNATED GROUP\b/i],
  ["languages", /^LANGUAGES\b/i],
  ["notice", /^NOTICE PERIOD\b/i],
  ["email", /^E-?MAIL(?: ADDRESS)?\b/i],
] as const;

const SECTIONS: [string, RegExp][] = [
  ["summary", /^(?:BRIEF CURRICULUM VITAE|EXECUTIVE SUMMARY)\b/i],
  ["qualifications", /^QUALIFICATIONS?$/i],
  ["certificates", /^CERTIFICATES(?: AND COURSES)?$/i],
  ["skills", /^SKILLS(?: MATRIX)?$/i],
  ["achievements", /^OTHER ACHIEVEMENTS$/i],
  ["employment", /^EMPLOYMENT (?:RECORD|HISTORY)$/i],
  ["references", /^REFERENCES$/i],
];

const BULLET_RE = /^[\s•▪●◦‣∙·*\-]+/;
const DOC_TITLE_RE = /^(?:BMW|TYME|NEF)\s*_?\s*\d{8}/i;

export function looksLikeSubmissionForm(text: string): boolean {
  return /FIRST NAME\s*&\s*(?:SECOND NAME|SURNAME)/i.test(text) && /EMPLOYMENT (?:RECORD|HISTORY)/i.test(text);
}

function cleanLines(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  // The PDF repeats the file's own title at the top of every page.
  return lines.filter((l) => !DOC_TITLE_RE.test(l));
}

/** A labelled header value: the rest of the label's line, or the line after it. */
function headerValue(lines: string[], label: RegExp): string | null {
  const i = lines.findIndex((l) => label.test(l));
  if (i < 0) return null;
  const rest = lines[i].replace(label, "").replace(/^[\s:]+/, "").trim();
  if (rest) return rest;
  const next = lines[i + 1];
  if (!next || HEADER_LABELS.some(([, re]) => re.test(next)) || SECTIONS.some(([, re]) => re.test(next))) return null;
  return next;
}

function sectionLines(lines: string[], name: string): string[] {
  const starts = SECTIONS.map(([n, re]) => [n, lines.findIndex((l) => re.test(l))] as const).filter(([, i]) => i >= 0);
  const me = starts.find(([n]) => n === name);
  if (!me) return [];
  const after = starts.filter(([, i]) => i > me[1]).map(([, i]) => i);
  const end = after.length ? Math.min(...after) : lines.length;
  return lines.slice(me[1] + 1, end);
}

/** The table's column header, whole or split over lines: "QUALIFICATION", "INSTITUTION YEAR". */
const COLUMN_HEADER_RE = /^(?:QUALIFICATION|INSTITUTION|YEAR|CERTIFICATES?)(?:\s+(?:QUALIFICATION|INSTITUTION|YEAR))*$/i;

const INSTITUTION_RE = /\b(?:University|UNISA|College|School|Academy|Institute|Technikon|Varsity|Polytechnic)\b/;

/** "BCom Accounting University of Example" -> degree and institution. */
function splitQualificationLine(text: string): { qualification: string; institution: string | null } {
  const uniOf = text.search(/\bUniversity of\b/);
  if (uniOf > 0) return { qualification: text.slice(0, uniOf).trim(), institution: text.slice(uniOf).trim() };
  const m = INSTITUTION_RE.exec(text);
  if (!m || m.index === 0) return { qualification: text, institution: null };
  // Up to two capitalised words before the keyword belong to the institution ("Example High School").
  const before = text.slice(0, m.index).trim().split(" ");
  let take = 0;
  while (take < 2 && take < before.length - 1 && /^[A-Z]/.test(before[before.length - 1 - take])) take++;
  const qualification = before.slice(0, before.length - take).join(" ");
  const institution = [...before.slice(before.length - take), text.slice(m.index)].join(" ").trim();
  return qualification ? { qualification, institution } : { qualification: text, institution: null };
}

function readQualifications(lines: string[]): { qualification: string; institution: string | null; year: string | null }[] {
  const body = lines.filter((l) => !COLUMN_HEADER_RE.test(l));
  const inline = body.some((l) => /\S.*\b(?:19|20)\d{2}$/.test(l) && !/^(?:19|20)\d{2}$/.test(l));
  if (!inline) return parseQualificationTable(body).map((r) => ({ ...r }));
  // PDF: one row per line ending in its year; a line with no year wraps the row before it.
  const rows: { qualification: string; institution: string | null; year: string | null }[] = [];
  for (const l of body) {
    const m = l.match(/^(.*\S)\s+((?:19|20)\d{2}|Current)$/i);
    if (m) {
      rows.push({ ...splitQualificationLine(m[1]), year: m[2] });
    } else if (rows.length) {
      rows[rows.length - 1].qualification += " " + l;
    } else {
      rows.push({ qualification: l, institution: null, year: null });
    }
  }
  return rows;
}

function readCertificates(lines: string[]): { certs: { name: string; institution: string | null; year: string | null }[]; tools: string[] } {
  if (lines.some((l) => /^INSTITUTION$/i.test(l))) {
    return {
      certs: parseQualificationTable(lines.filter((l) => !COLUMN_HEADER_RE.test(l))).map((r) => ({
        name: r.qualification,
        institution: r.institution,
        year: r.year,
      })),
      tools: [],
    };
  }
  const certs: { name: string; institution: string | null; year: string | null }[] = [];
  const tools: string[] = [];
  let inTools = false;
  for (const raw of lines) {
    const l = raw.replace(BULLET_RE, "").trim();
    if (!l || COLUMN_HEADER_RE.test(l)) continue;
    if (/:$/.test(l) && l.length <= 40) {
      inTools = /system|software|tool|technical|computer/i.test(l);
      continue;
    }
    if (inTools) tools.push(...expandSkillLine(l));
    else certs.push({ name: l, institution: null, year: l.match(/\b((?:19|20)\d{2})\b/)?.[1] ?? null });
  }
  return { certs, tools };
}

interface Block {
  company: string | null;
  position: string | null;
  date: string | null;
  duties: string[];
}

const JOB_LABELS: [keyof Omit<Block, "duties">, RegExp][] = [
  ["company", /^Company\s*:\s*/i],
  ["position", /^(?:Position|Role|Job Title)\s*:\s*/i],
  ["date", /^(?:Employment Date|Duration|Period|Dates?)\s*:\s*/i],
];

function readEmployment(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let cur: Block | null = null;
  let queue: (keyof Omit<Block, "duties">)[] = [];
  let inDuties = false;
  const bulleted = lines.some((l) => BULLET_RE.test(l) && /^[•▪●]/.test(l));

  for (const line of lines) {
    const job = JOB_LABELS.find(([, re]) => re.test(line));
    if (job) {
      const [key, re] = job;
      if (key === "company") {
        if (cur) blocks.push(cur);
        cur = { company: null, position: null, date: null, duties: [] };
        queue = [];
        inDuties = false;
      }
      if (!cur) continue;
      const value = line.replace(re, "").trim();
      if (value) cur[key] = value;
      else queue.push(key);
      continue;
    }
    if (!cur) continue;
    if (/^(?:Duties|Responsibilities)\s*:?\s*/i.test(line)) {
      inDuties = true;
      const rest = line.replace(/^(?:Duties|Responsibilities)\s*:?\s*/i, "").trim();
      if (rest) cur.duties.push(rest);
      continue;
    }
    // Word copy: values follow their labels in order.
    if (queue.length && !inDuties) {
      cur[queue.shift()!] = line;
      continue;
    }
    if (!inDuties) continue;
    const item = line.replace(BULLET_RE, "").trim();
    if (!item) continue;
    // In the PDF a duty that wraps continues on a line with no bullet.
    // A line ending in a colon is a sub-heading ("2013 – Treasury Accounting – Main Areas:"), never a wrap.
    if (bulleted && !BULLET_RE.test(line) && cur.duties.length && !/:$/.test(cur.duties[cur.duties.length - 1]) && !/:$/.test(item)) {
      cur.duties[cur.duties.length - 1] += " " + item;
    } else {
      cur.duties.push(item);
    }
  }
  if (cur) blocks.push(cur);
  return blocks.filter((b) => b.company || b.position);
}

/**
 * List items with their bullets gone. When the list is bulleted (the PDF), a
 * line with no bullet is the item before it wrapping, not an item of its own.
 */
function joinWrapped(lines: string[]): string[] {
  const bulleted = lines.some((l) => /^[•▪●]/.test(l));
  const out: string[] = [];
  for (const line of lines) {
    const item = line.replace(BULLET_RE, "").trim();
    if (!item) continue;
    if (bulleted && !BULLET_RE.test(line) && out.length) out[out.length - 1] += " " + item;
    else out.push(item);
  }
  return out;
}

/** A date of birth only when the cell is a date; an ID number is dropped. */
function dateOfBirth(value: string | null): string | null {
  if (!value) return null;
  if (/\d{10,}/.test(value.replace(/\s/g, ""))) return null;
  return /\d/.test(value) ? value : null;
}

export function parseSubmissionForm(text: string, now: Date = new Date()): ExtractedCandidateFields | null {
  if (!looksLikeSubmissionForm(text)) return null;
  const lines = cleanLines(text);
  const name = headerValue(lines, NAME_LABEL_RE);
  if (!name) return null;

  const fields = emptyExtractedFields();
  // "Test Person (CA (SA))": a designation written after the name is a credential, not part of it.
  const designation = name.match(/\s*\(\s*((?:CA\s*\(SA\)|CA|ACCA|CIMA|CFA|CPA|CIA|PMP|SAIPA)[^()]*)\s*\)\s*$/i);
  fields.full_name = designation ? name.slice(0, designation.index).trim() : name;
  fields.current_role = headerValue(lines, /^POSITION\b/i);
  fields.designated_group = headerValue(lines, /^DESIGNATED GROUP\b/i);
  const email = headerValue(lines, /^E-?MAIL(?: ADDRESS)?\b/i);
  fields.email = email && /@/.test(email) ? email : null;
  fields.languages = splitList(headerValue(lines, /^LANGUAGES\b/i));
  fields.date_of_birth = dateOfBirth(headerValue(lines, /^ID NUMBER\s*\/\s*DOB\b/i));
  const notice = headerValue(lines, /^NOTICE PERIOD\b/i);
  fields.availability = mapAvailability(notice) ?? (notice && /immediate/i.test(notice) ? "available" : undefined);
  fields.availability_note = notice;

  const summaryAll = sectionLines(lines, "summary")
    .map((l) => l.replace(/^EXECUTIVE SUMMARY\s*:?\s*/i, ""))
    .filter((l) => l && !/^EXECUTIVE SUMMARY\s*:?$/i.test(l));
  // Some copies put an "ACHIEVEMENTS:" paragraph inside the summary block.
  const cut = summaryAll.findIndex((l) => /^ACHIEVEMENTS?\s*:/i.test(l));
  const summary = cut >= 0 ? summaryAll.slice(0, cut) : summaryAll;
  const summaryAchievements = cut >= 0
    ? [summaryAll[cut].replace(/^ACHIEVEMENTS?\s*:\s*/i, ""), ...summaryAll.slice(cut + 1)].join(" ").trim()
    : "";
  fields.professional_summary = summary.join("\n").trim() || null;

  const education = readQualifications(sectionLines(lines, "qualifications"));
  fields.education = education.map((e) => ({ qualification: e.qualification, field: null, institution: e.institution, year: e.year }));
  fields.qualifications = education.map((e) => e.qualification);

  const { certs, tools } = readCertificates(sectionLines(lines, "certificates"));
  if (designation && !certs.some((c) => c.name.replace(/\s/g, "").toUpperCase().includes(designation[1].replace(/\s/g, "").toUpperCase()))) {
    certs.unshift({ name: designation[1].replace(/\s+/g, ""), institution: null, year: null });
  }
  fields.certificates = certs;
  fields.certifications = certs.map((c) => c.name);

  const listed = sectionLines(lines, "skills")
    .map((l) => l.replace(BULLET_RE, "").trim())
    .flatMap((l) => expandSkillLine(l))
    .filter((s) => s && !isSkillHeading(s));
  const { technical, professional } = classifySkills([...listed, ...tools]);
  fields.skills = [...new Set(professional)];
  fields.technical_skills = [...new Set(technical)];

  const achievements = [...(summaryAchievements ? [summaryAchievements] : []), ...joinWrapped(sectionLines(lines, "achievements"))];
  fields.achievements = achievements.length ? achievements.map((a) => `• ${a}`).join("\n") : null;

  const blocks = readEmployment(sectionLines(lines, "employment"));
  fields.work_experience = blocks.map((b): WorkExperience => {
    const d = splitDuration(b.date);
    return {
      title: b.position ?? "",
      company: b.company ?? "",
      start_date: d.start,
      end_date: d.end,
      is_current: d.current,
      description: b.duties.map((x) => `• ${x}`).join("\n") || null,
    };
  });
  fields.years_experience = yearsFromRows(blocks.map((b) => b.date ?? ""), now.getUTCFullYear());
  return fields;
}
