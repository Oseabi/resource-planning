import { describe, expect, it } from "vitest";
import { looksLikeSubmissionForm, parseSubmissionForm } from "@/lib/extraction/submission-form";

const NOW = new Date("2020-06-01T00:00:00Z");

// The Word copy: every label and value on its own line.
const WORD = [
  "FIRST NAME & SECOND NAME",
  "Test Person",
  "POSITION",
  "Financial Analyst",
  "ID NUMBER/DOB",
  "14/05/1984",
  "DESIGNATED GROUP",
  "Black Male",
  "LANGUAGES",
  "English, Sepedi",
  "NOTICE PERIOD",
  "1 Month",
  "BRIEF CURRICULUM VITAE",
  "EXECUTIVE SUMMARY: ",
  "A graduate with ten years in finance.",
  "QUALIFICATION",
  "QUALIFICATION",
  "INSTITUTION",
  "YEAR",
  "B Com Accounting Degree",
  "Example University",
  "2007",
  "CERTIFICATES AND COURSES",
  "QUALIFICATION",
  "INSTITUTION",
  "YEAR",
  "Leadership Certificate",
  "Example Academy",
  "2015",
  "SKILLS MATRIX",
  "Microsoft Office",
  "SAP Business Planning and Consolidation (BPC)",
  "EMPLOYMENT RECORD",
  "Company:",
  "Position:",
  "Employment Date:",
  "Example Media SA",
  "Finance Analyst",
  "January 2018 - Current",
  "Duties:",
  "Preparing monthly financial packs",
  "Monitoring division spend",
  "Company:",
  "Position:",
  "Employment Date:",
  "Example Media SA",
  "Accountant",
  "August 2012 - May 2017",
  "Duties:",
  "Preparing tax schedules",
].join("\n");

// The PDF copy: labels and values share a line, the title repeats per page.
const PDF = [
  "BMW 20200101_ Test Person Two",
  "FIRST NAME & SECOND NAME Test Person Two",
  "POSITION Financial Accountant",
  "ID NUMBER/DOB 9001015800089",
  "DESIGNATED GROUP Black Female",
  "LANGUAGES English",
  "NOTICE PERIOD Available Immediately",
  "BRIEF CURRICULUM VITAE",
  "EXECUTIVE SUMMARY:",
  "A newly qualified accountant.",
  "QUALIFICATION",
  "QUALIFICATION",
  "INSTITUTION YEAR",
  "Postgraduate diploma in University of Example 2016",
  "Accounting (PGDA)",
  "Matric Example High School 2010",
  "CERTIFICATES AND COURSES",
  " Initial Test of Competency (ITC): 2017 examination",
  "System Experience:",
  " Basic SAP and OneSource (Tax software).",
  "OTHER ACHIEVEMENTS",
  " Awarded a bursary in 2011",
  "EMPLOYMENT RECORD",
  "Company: Example Ports Limited",
  "Employment Date: March 2017 – March 2020",
  "Duties:",
  " Computed income tax and value added tax",
  " Prepared monthly reconciliations for accounts payable and",
  "receivables",
  "BMW 20200101_ Test Person Two",
].join("\n");

describe("parseSubmissionForm", () => {
  it("recognises the form and nothing else", () => {
    expect(looksLikeSubmissionForm(WORD)).toBe(true);
    expect(looksLikeSubmissionForm("FULL NAME (S)\nSomeone\nEMPLOYMENT RECORD")).toBe(false);
  });

  it("reads the Word copy, labels and values on separate lines", () => {
    const f = parseSubmissionForm(WORD, NOW)!;
    expect(f.full_name).toBe("Test Person");
    expect(f.current_role).toBe("Financial Analyst");
    expect(f.date_of_birth).toBe("14/05/1984");
    expect(f.languages).toEqual(["English", "Sepedi"]);
    expect(f.availability).toBe("notice_period");
    expect(f.professional_summary).toBe("A graduate with ten years in finance.");
    expect(f.education[0]).toMatchObject({ qualification: "B Com Accounting Degree", institution: "Example University", year: "2007" });
    expect(f.certifications).toEqual(["Leadership Certificate"]);
    expect(f.work_experience.map((j) => [j.company, j.title, j.start_date, j.end_date, j.is_current])).toEqual([
      ["Example Media SA", "Finance Analyst", "January 2018", null, true],
      ["Example Media SA", "Accountant", "August 2012", "May 2017", false],
    ]);
    expect(f.work_experience[0].description).toBe("• Preparing monthly financial packs\n• Monitoring division spend");
  });

  it("reads the PDF copy and never keeps an ID number", () => {
    const f = parseSubmissionForm(PDF, NOW)!;
    expect(f.full_name).toBe("Test Person Two");
    expect(f.date_of_birth).toBeNull();
    expect(f.availability).toBe("available");
    expect(f.education.map((e) => [e.qualification, e.institution, e.year])).toEqual([
      ["Postgraduate diploma in Accounting (PGDA)", "University of Example", "2016"],
      ["Matric", "Example High School", "2010"],
    ]);
    expect(f.certifications).toEqual(["Initial Test of Competency (ITC): 2017 examination"]);
    expect([...f.skills, ...f.technical_skills].join(" ")).toMatch(/SAP/);
    expect(f.achievements).toBe("• Awarded a bursary in 2011");
    const job = f.work_experience[0];
    expect(job).toMatchObject({ company: "Example Ports Limited", start_date: "March 2017", end_date: "March 2020" });
    expect(job.description).toBe(
      "• Computed income tax and value added tax\n• Prepared monthly reconciliations for accounts payable and receivables",
    );
    expect(JSON.stringify(f)).not.toContain("9001015800089");
  });
});

describe("parseSubmissionForm, a designation after the name", () => {
  it("moves it to the certificates", () => {
    const f = parseSubmissionForm(WORD.replace("Test Person\n", "Test Person (CA (SA))\n"), NOW)!;
    expect(f.full_name).toBe("Test Person");
    expect(f.certifications[0]).toBe("CA(SA)");
  });
});

describe("parseSubmissionForm, an email field", () => {
  it("reads the candidate's email from its own label", () => {
    const f = parseSubmissionForm(WORD.replace("NOTICE PERIOD\n1 Month\n", "NOTICE PERIOD\n1 Month\nEMAIL ADDRESS\ntest.person@example.com\n"), NOW)!;
    expect(f.email).toBe("test.person@example.com");
    expect(f.availability_note).toBe("1 Month");
  });
});
