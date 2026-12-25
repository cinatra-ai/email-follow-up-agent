// The follow-up days are typed as plain lines and read by the flow
// (cinatra-ai/cinatra#5649).
//
// The start form asks for `followUpDays` with the application's own list field:
// a text box, one value per line, which hands the flow a list of TEXT lines.
// Callers that start the agent without the form (a chat request, a seeded run)
// hand on real numbers. The flow reads both the same way, in one jq step right
// after the start, and ends the run with a plain sentence before anything is
// drafted when the days are not usable. Every step that reads `followUpDays`
// gets a list of whole numbers.
//
// The declared item type stays `integer`: the application's input check at its
// A2A boundary reads `integer` items as numbers, so callers that pass real
// numbers keep working, and it cannot read a union of item types at all. The
// flow runtime, as the application mounts a flow, does not carry the item type
// (it reads the items as any value), so the text lines of the start form start
// the flow as well and the step below reads them. There is no maximum length of
// the list; a day entered twice counts once, and the days are handed on in
// ascending order (cinatra-ai/cinatra#6837). The jq programs are
// run with the jq command line tool, as the runtime's extract step runs them:
// an output whose program answers null or fails keeps its declared default.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const oas = JSON.parse(readFileSync(join(root, "cinatra/oas.json"), "utf8"));
const refs = oas.$referenced_components ?? {};
const start = refs.start;

const RULE = " Enter whole numbers from 1 to 30, one per line.";
const DESCRIPTION =
  "Whole numbers from 1 to 30: the days after the first email on which a follow-up goes out.";
/** The host's bounds on a refusal sentence (cinatra src/lib/extension-tool-dispatch.ts). */
const SENTENCE_MAX = 400;
// Written as code points so that no editor or tool turns them into raw characters.
const NBSP = String.fromCharCode(0xa0);
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);
const LINE_BREAK = new RegExp("[\\r\\n" + LINE_SEPARATOR + PARAGRAPH_SEPARATOR + "]");

// ---- the runner of the template and extract steps ----

const TEMPLATE_SLOT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*tojson\s*\|\s*replace\('`',\s*'\\\\u0060'\)\s*\}\}/g;

/** Jinja's `tojson` (htmlsafe_json_dumps): JSON with <, >, & and ' as \u escapes. */
const jinjaToJson = (value) =>
  JSON.stringify(value ?? null).replace(/[<>&']/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

function renderTemplate(step, inputs) {
  if (/\{\{|\{%|\{#/.test(step.template.replace(TEMPLATE_SLOT, ""))) {
    throw new Error(`${step.id}: a template form this test does not render`);
  }
  return step.template.replace(TEMPLATE_SLOT, (_, name) => {
    if (!Object.hasOwn(inputs, name)) throw new Error(`${step.id}: the slot ${name} has no input`);
    return jinjaToJson(inputs[name]).replace(/`/g, "\\u0060");
  });
}

function jq(program, text) {
  try {
    return JSON.parse(execFileSync("jq", ["-c", program], {
      input: text, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024,
    }));
  } catch {
    return null;
  }
}

function extract(step, text) {
  assert.equal(text.includes("```"), false, `${step.id} is given no code fence`);
  JSON.parse(text);
  const outputs = {};
  for (const output of step.outputs) {
    const answer = jq(step.output_values[output.title], text);
    outputs[output.title] = answer === null ? output.default : answer;
  }
  return outputs;
}

/** The branch a BranchingNode takes for a value. */
const branchOf = (step, value) => (Object.hasOwn(step.mapping, value) ? step.mapping[value] : "default");

/** The check of the days the flow hands on, for a start input value. */
const readDays = (followUpDays) => extract(refs.cadence_days, renderTemplate(refs.cadence_wrap, { followUpDays }));
/** The same, for the raw JSON text of the list (to hand on a literal such as 3.0). */
const readDaysText = (listText) => extract(refs.cadence_days, `{"followUpDays": ${listText}}`);

/** One run from the start to the first step after the check: where it goes and what it carries. */
function run(followUpDays) {
  const out = readDays(followUpDays);
  const branch = branchOf(refs.cadence_branch, out.verdict);
  return branch === "ok"
    ? { branch, next: "read_first_mails", days: out.days }
    : { branch, next: "cadence_refuse", sentence: out.sentence };
}

const refused = (followUpDays) => {
  const r = run(followUpDays);
  assert.equal(r.next, "cadence_refuse", `${JSON.stringify(followUpDays)} was not refused`);
  return r.sentence;
};

const controlEdges = (oas.control_flow_connections ?? []).map((e) => ({
  from: e.from_node.$component_ref,
  branch: e.from_branch ?? null,
  to: e.to_node.$component_ref,
}));
const nextOf = (from, branch = null) =>
  controlEdges.filter((e) => e.from === from && e.branch === branch).map((e) => e.to);
const dataEdges = (oas.data_flow_connections ?? []).map((e) => ({
  from: e.source_node.$component_ref,
  output: e.source_output,
  to: e.destination_node.$component_ref,
  input: e.destination_input,
}));
const edgesInto = (to, input) => dataEdges.filter((e) => e.to === to && e.input === input);
const sourcesInto = (to, input) => edgesInto(to, input).map((e) => `${e.from}.${e.output}`);

// ---- the declaration ----

test("the start input keeps its integer items and is described for the person who types the lines", () => {
  for (const [where, field] of [
    ["the start form", start.inputs.find((i) => i.title === "followUpDays")],
    ["the flow", oas.inputs.find((i) => i.title === "followUpDays")],
  ]) {
    assert.ok(field, `${where} has no follow-up days input`);
    assert.equal(field.type, "array");
    assert.deepEqual(field.json_schema, { items: { type: "integer" } }, `${where} declares another item type`);
    assert.equal(field.description, DESCRIPTION, `${where} describes the field in other words`);
    assert.equal(Object.hasOwn(field, "default"), false, `${where} defaults the days away`);
  }
  const meta = start.metadata.cinatra;
  assert.ok(meta.required.includes("followUpDays"), "the days are no longer asked for");
  assert.ok(!(meta.hidden ?? []).includes("followUpDays"), "the days are hidden from the start form");
});

test("no step names a screen binding", () => {
  assert.equal(Object.hasOwn(start.metadata.cinatra, "inputRenderers"), false, "the start step still names input screens");
  const text = JSON.stringify(oas);
  assert.equal(text.includes("inputRenderers"), false);
  assert.equal(text.includes("follow-up-cadence"), false, "the flow still names the cadence screen");
  assert.equal(text.includes(pkg.name + ":"), false, "the flow still names a binding of this package");
  assert.equal(/"(?:x-renderer|a2uiSurfaceId|hitlScreens)"/.test(text), false, "a step names a screen");
  assert.equal(text.includes("renderer"), false, "the flow still speaks of a renderer");
});

// ---- numbers and text lines are read the same way ----

test("numbers pass unchanged", () => {
  assert.deepEqual(run([3, 7, 14]), { branch: "ok", next: "read_first_mails", days: [3, 7, 14] });
  assert.deepEqual(run([1]).days, [1]);
  assert.deepEqual(run([30]).days, [30]);
  assert.deepEqual(run([14, 3, 7]).days, [3, 7, 14], "the days are in ascending order");
  assert.deepEqual(readDaysText("[3.0, 7]").days, [3, 7], "a whole number written with a fraction part of zero is a whole number");
});

test("text lines become the same numbers", () => {
  assert.deepEqual(run(["3", "7", "14"]), { branch: "ok", next: "read_first_mails", days: [3, 7, 14] });
  assert.deepEqual(run([" 7 ", "\t14" + NBSP]).days, [7, 14], "surrounding blanks are cut");
  assert.deepEqual(run(["007", "30", "1"]).days, [1, 7, 30], "leading zeros are digits");
  assert.deepEqual(run([3, "7", 14]).days, [3, 7, 14], "a list may mix both forms");
});

test("blank lines are dropped, a day entered twice counts once and the days are in ascending order", () => {
  assert.deepEqual(run(["", "3", "   ", "7", ""]).days, [3, 7]);
  assert.deepEqual(run(["7", "3", "3"]).days, [3, 7]);
  assert.deepEqual(run(["7", 7, "07"]).days, [7], "the same day in another form is the same day");
});

test("numbers and the same numbers as text hand on exactly the same list", () => {
  const fromNumbers = run([3, 7, 14]).days;
  const fromLines = run(["3", "7", "14"]).days;
  assert.deepEqual(fromLines, fromNumbers);
  assert.ok(fromLines.every(Number.isInteger));
  assert.equal(JSON.stringify(fromLines), "[3,7,14]");
  // The model step reads `{{ followUpDays }}` and the runtime renders a list of whole
  // numbers as "[3, 7, 14]": the prompt is the same for either form.
  const rendered = (days) => "[" + days.join(", ") + "]";
  const prompt = (days) => refs.followup.data.user.replace("{{ followUpDays }}", rendered(days));
  assert.equal(prompt(fromLines), prompt(fromNumbers));
  assert.match(prompt(fromLines), /- followUpDays: \[3, 7, 14\]\n/);
});

test("the list has no maximum length", () => {
  const many = Array.from({ length: 40 }, (_, i) => (i % 30) + 1);
  const each = Array.from({ length: 30 }, (_, i) => i + 1);
  assert.deepEqual(run(many).days, each);
  assert.deepEqual(run(many.map(String)).days, each);
});

// ---- each refusal ends the run with its sentence ----

test("a value that is not a whole number is refused and named", () => {
  const sentence = (value) => `The follow-up day '${value}' is not a whole number.${RULE}`;
  assert.equal(refused(["abc"]), sentence("abc"));
  assert.equal(refused(["2.5"]), sentence("2.5"));
  assert.equal(refused(["+3"]), sentence("+3"));
  assert.equal(refused(["-3"]), sentence("-3"));
  assert.equal(refused(["1e1"]), sentence("1e1"));
  assert.equal(refused(["3 4"]), sentence("3 4"));
  assert.equal(refused(["3,5"]), sentence("3,5"));
  assert.equal(refused([2.5]), sentence("2.5"));
  assert.equal(refused([true]), sentence("true"));
  assert.equal(refused([null]), sentence("null"));
  assert.equal(refused([[3]]), sentence("?3?"), "a list inside the list is refused, shown in plain characters");
});

test("a day outside 1 to 30 is refused and named", () => {
  const sentence = (value) => `The follow-up day '${value}' is not between 1 and 30.${RULE}`;
  assert.equal(refused(["0"]), sentence("0"));
  assert.equal(refused(["31"]), sentence("31"));
  assert.equal(refused(["000"]), sentence("000"));
  assert.equal(refused([45]), sentence("45"));
  assert.equal(refused([0]), sentence("0"));
  assert.equal(refused([3, 7, "99"]), sentence("99"));
});

test("the first bad value in the list is the one named", () => {
  assert.match(refused(["3", "x", "99"]), /^The follow-up day 'x' is not a whole number\./);
  assert.match(refused(["99", "x"]), /^The follow-up day '99' is not between 1 and 30\./);
});

test("an empty list, or lines that are all blank, is refused", () => {
  const sentence = `No follow-up day was entered.${RULE}`;
  assert.equal(refused([]), sentence);
  assert.equal(refused(["", "  ", "\t"]), sentence);
});

test("a value that is not a list is refused", () => {
  const sentence = `The follow-up days were not given as a list.${RULE}`;
  for (const value of ["5", 5, null, {}, true]) assert.equal(refused(value), sentence);
});

test("a named value is cut short and shown in plain characters, so the host repeats the sentence", () => {
  assert.equal(
    refused(["x".repeat(50)]),
    `The follow-up day '${"x".repeat(20)}...' is not a whole number.${RULE}`,
  );
  const hostile = [
    "a/b\\c\nd`e\"f{{g}}",
    "x".repeat(60),
    "/etc/passwd/x",
    "line one\r\nline two",
    "sk-ant-abcdefghijklmnop",
    "\u0000" + LINE_SEPARATOR + "é",
  ];
  for (const value of hostile) {
    const sentence = refused([value]);
    assert.ok(sentence.length > 0 && sentence.length <= SENTENCE_MAX, "the sentence is within the host's length bound");
    assert.equal(LINE_BREAK.test(sentence), false, "the sentence holds a line break");
    assert.equal(/[A-Za-z0-9_-]{40,}/.test(sentence), false, "the sentence holds a long token");
    assert.equal(/[\\/`"{}]/.test(sentence.replace(RULE, "")), false, "the sentence holds a character the host or a template reads");
    assert.match(sentence, /is not a whole number\./);
  }
});

test("a check that fails to run keeps its defaults, which refuse the run", () => {
  const verdictDefault = refs.cadence_days.outputs.find((o) => o.title === "verdict").default;
  assert.equal(branchOf(refs.cadence_branch, verdictDefault), "default");
  assert.equal(branchOf(refs.cadence_branch, "refused"), "default");
  assert.equal(branchOf(refs.cadence_branch, "ok"), "ok");
  assert.equal(jq(refs.cadence_days.output_values.verdict, "not json"), null);
});

// ---- the shape of the flow ----

test("a refusal ends the run before any draft is made", () => {
  assert.deepEqual(nextOf("start"), ["cadence_wrap"]);
  assert.deepEqual(nextOf("cadence_wrap"), ["cadence_days"]);
  assert.deepEqual(nextOf("cadence_days"), ["cadence_branch"]);
  assert.deepEqual(nextOf("cadence_branch", "ok"), ["read_first_mails"]);
  assert.deepEqual(nextOf("cadence_branch", "default"), ["cadence_refuse"]);
  assert.deepEqual(nextOf("cadence_refuse"), ["cadence_refused"]);
  assert.deepEqual(nextOf("cadence_refused"), ["end"]);
  // From the refusal no road leads to the drafting step.
  const seen = new Set();
  const walk = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const e of controlEdges.filter((x) => x.from === id)) walk(e.to);
  };
  walk("cadence_refuse");
  assert.equal(seen.has("followup"), false, "the refusal leads on to the drafting step");
  // And only the checked plan of the mails leads to the drafting step.
  assert.deepEqual(controlEdges.filter((e) => e.to === "followup").map((e) => `${e.from}:${e.branch}`), ["plan_branch:ok"]);
  assert.deepEqual(controlEdges.filter((e) => e.to === "read_first_mails").map((e) => `${e.from}:${e.branch}`), ["cadence_branch:ok"]);
});

test("the refusal fails the run with the sentence of the check", () => {
  const step = refs.cadence_refuse;
  assert.equal(step.component_type, "ApiNode");
  assert.equal(step.data.tool, "run_refuse");
  assert.deepEqual(step.data.input, { sentence: "{{ sentence }}" });
  assert.equal(step.data.agent_run_id, "{{ agent_run_id }}");
  assert.deepEqual(sourcesInto("cadence_refuse", "sentence"), ["cadence_days.sentence"]);
  assert.deepEqual(sourcesInto("cadence_refuse", "agent_run_id"), ["start.agent_run_id"]);
  const closing = refs.cadence_refused;
  assert.equal(closing.component_type, "OutputMessageNode");
  assert.equal(closing.message, "{{ sentence }}");
  assert.deepEqual(sourcesInto("cadence_refused", "sentence"), ["cadence_days.sentence"]);
});

test("every step that reads the days gets whole numbers, and only from the check", () => {
  const readers = Object.entries(refs)
    .filter(([id, node]) => id !== "start" && (node.inputs ?? []).some((i) => i.title === "followUpDays"))
    .map(([id]) => id)
    .sort();
  assert.deepEqual(readers, ["cadence_wrap", "followup", "hand_on_wrap", "mails_wrap", "plan_wrap"]);
  assert.deepEqual(sourcesInto("cadence_wrap", "followUpDays"), ["start.followUpDays"]);
  for (const id of ["plan_wrap", "followup", "hand_on_wrap", "mails_wrap"]) {
    assert.deepEqual(sourcesInto(id, "followUpDays"), ["cadence_days.days"]);
  }
  assert.deepEqual(
    dataEdges.filter((e) => e.from === "start" && e.output === "followUpDays").map((e) => e.to),
    ["cadence_wrap"],
    "a step reads the start form's days without the check",
  );
  const days = refs.cadence_days.outputs.find((o) => o.title === "days");
  assert.equal(days.type, "array");
  assert.deepEqual(days.json_schema, { items: { type: "integer" } });
  assert.match(refs.followup.data.user, /- followUpDays: \{\{ followUpDays \}\}\n/);
  assert.equal(refs.followup.data.system.includes("follow-up-cadence"), false);
});

test("the check reads only what the template hands on", () => {
  const text = renderTemplate(refs.cadence_wrap, { followUpDays: ["3", "`x`"] });
  assert.equal(text.includes("`"), false, "the text holds a code fence");
  assert.deepEqual(JSON.parse(text), { followUpDays: ["3", "`x`"] });
  assert.equal(refs.cadence_wrap.inputs.length, 1);
  assert.equal(refs.cadence_days.inputs.length, 1);
  assert.deepEqual(sourcesInto("cadence_days", "text"), ["cadence_wrap.output"]);
});
